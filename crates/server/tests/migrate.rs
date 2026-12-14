#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    fs,
    path::{Path, PathBuf},
};

use ax_server::migrate;
use serde::Deserialize;
use sqlx::PgPool;

const REPO_MIGRATIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../db/migrations");

/// 기존 설치에서 Drizzle이 `drizzle.__drizzle_migrations`에 쓴 행(0000-0037)이다.
/// TS Drizzle 마이그레이터로 빈 DB에 적용해 뽑은 값이며, 적용된 마이그레이션은 바뀌지 않는다.
#[derive(Deserialize)]
struct Row {
    hash: String,
    created_at: i64,
}

fn drizzle_rows() -> Vec<Row> {
    let text = fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/drizzle-journal.json"
    ))
    .unwrap();
    serde_json::from_str(&text).unwrap()
}

async fn journal(pool: &PgPool) -> Vec<(String, i64)> {
    sqlx::query_as("SELECT hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id")
        .fetch_all(pool)
        .await
        .unwrap()
}

async fn public_tables(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM information_schema.tables \
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

/// 저널의 처음 38개 항목과 그 SQL만 임시 디렉터리로 복사한다. 이후 마이그레이션이
/// 저장소에 더해져도 이 시험의 개수(38, 137, 39)는 바뀌지 않는다.
struct Workdir(PathBuf);

impl Workdir {
    fn first_38() -> Self {
        let root = std::env::temp_dir().join(format!("ax-migrate-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("meta")).unwrap();
        let text =
            fs::read_to_string(Path::new(REPO_MIGRATIONS).join("meta/_journal.json")).unwrap();
        let mut journal: serde_json::Value = serde_json::from_str(&text).unwrap();
        let entries = journal["entries"].as_array_mut().unwrap();
        entries.truncate(38);
        assert_eq!(entries.len(), 38);
        for entry in entries.iter() {
            let file = format!("{}.sql", entry["tag"].as_str().unwrap());
            fs::copy(Path::new(REPO_MIGRATIONS).join(&file), root.join(&file)).unwrap();
        }
        fs::write(
            root.join("meta/_journal.json"),
            serde_json::to_string_pretty(&journal).unwrap() + "\n",
        )
        .unwrap();
        Self(root)
    }
}

impl Drop for Workdir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[sqlx::test]
async fn applies_all_then_nothing(pool: PgPool) {
    let work = Workdir::first_38();
    let dir = work.0.as_path();
    assert_eq!(migrate::run(&pool, dir).await.unwrap(), 38);
    assert_eq!(public_tables(&pool).await, 137);
    assert_eq!(journal(&pool).await.len(), 38);
    assert_eq!(migrate::run(&pool, dir).await.unwrap(), 0);
    assert_eq!(journal(&pool).await.len(), 38);
}

#[sqlx::test]
async fn journal_rows_equal_what_drizzle_wrote(pool: PgPool) {
    let work = Workdir::first_38();
    migrate::run(&pool, &work.0).await.unwrap();
    let expected: Vec<(String, i64)> = drizzle_rows()
        .into_iter()
        .map(|row| (row.hash, row.created_at))
        .collect();
    assert_eq!(expected.len(), 38);
    assert_eq!(journal(&pool).await, expected);
}

#[sqlx::test]
async fn existing_install_applies_nothing(pool: PgPool) {
    // Drizzle이 남긴 상태를 그대로 만들어 둔다(스키마 없이 저널 행만).
    sqlx::raw_sql(
        "CREATE SCHEMA drizzle; \
         CREATE TABLE drizzle.__drizzle_migrations \
         (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)",
    )
    .execute(&pool)
    .await
    .unwrap();
    for row in drizzle_rows() {
        sqlx::query("INSERT INTO drizzle.__drizzle_migrations (hash, created_at) VALUES ($1, $2)")
            .bind(row.hash)
            .bind(row.created_at)
            .execute(&pool)
            .await
            .unwrap();
    }
    let work = Workdir::first_38();
    assert_eq!(migrate::run(&pool, &work.0).await.unwrap(), 0);
    assert_eq!(journal(&pool).await.len(), 38);
}

#[sqlx::test]
async fn one_new_sql_applies_one(pool: PgPool) {
    let work = Workdir::first_38();
    migrate::run(&pool, &work.0).await.unwrap();

    let sql = migrate::new_migration(&work.0, "add_probe").unwrap();
    assert_eq!(sql.file_name().unwrap(), "0038_add_probe.sql");
    fs::write(&sql, "CREATE TABLE probe (id int);\n").unwrap();

    assert_eq!(migrate::run(&pool, &work.0).await.unwrap(), 1);
    assert_eq!(journal(&pool).await.len(), 39);
    assert_eq!(migrate::run(&pool, &work.0).await.unwrap(), 0);
    let exists: bool = sqlx::query_scalar("SELECT to_regclass('public.probe') IS NOT NULL")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(exists);
}

#[sqlx::test]
async fn failing_second_statement_rolls_everything_back(pool: PgPool) {
    let work = Workdir::first_38();
    migrate::run(&pool, &work.0).await.unwrap();

    let sql = migrate::new_migration(&work.0, "broken").unwrap();
    fs::write(
        &sql,
        "CREATE TABLE probe (id int);\n--> statement-breakpoint\nSELECT 1/0;\n",
    )
    .unwrap();

    assert!(migrate::run(&pool, &work.0).await.is_err());
    assert_eq!(journal(&pool).await.len(), 38);
    let exists: bool = sqlx::query_scalar("SELECT to_regclass('public.probe') IS NOT NULL")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!exists, "첫 statement도 되돌려져야 한다");
}

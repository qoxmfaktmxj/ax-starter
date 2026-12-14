//! Drizzle 저널(`drizzle.__drizzle_migrations`)과 바이트 호환인 마이그레이션 실행기.
//! 이미 설치된 DB는 다시 적용하지 않도록 해시는 SQL 원문의 sha256, `created_at`은 저널의 `when`이다.

use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;

const BREAKPOINT: &str = "--> statement-breakpoint";

#[derive(Serialize, Deserialize)]
struct Journal {
    version: String,
    dialect: String,
    entries: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    idx: usize,
    version: String,
    when: i64,
    tag: String,
    breakpoints: bool,
}

fn read_journal(dir: &Path) -> anyhow::Result<Journal> {
    let path = dir.join("meta/_journal.json");
    let text = fs::read_to_string(&path).with_context(|| format!("{}", path.display()))?;
    serde_json::from_str(&text).with_context(|| format!("{}", path.display()))
}

/// 저널에 없는 SQL 파일은 무시하고, 저널에 있는데 파일이 없으면 실패한다(Drizzle과 같다).
/// 아직 적용되지 않은 항목(`when`이 저장된 `max(created_at)`보다 큰 것)을 한 트랜잭션에서
/// 저널 순서대로 적용하고 적용한 개수를 돌려준다. 하나라도 실패하면 모두 되돌린다.
pub async fn run(pool: &PgPool, dir: &Path) -> anyhow::Result<usize> {
    let journal = read_journal(dir)?;
    sqlx::raw_sql(
        r#"CREATE SCHEMA IF NOT EXISTS "drizzle";
           CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_migrations" (
               id SERIAL PRIMARY KEY,
               hash text NOT NULL,
               created_at bigint
           )"#,
    )
    .execute(pool)
    .await?;
    let last: Option<i64> =
        sqlx::query_scalar(r#"SELECT max(created_at) FROM "drizzle"."__drizzle_migrations""#)
            .fetch_one(pool)
            .await?;

    #[expect(
        clippy::disallowed_methods,
        reason = "일회 실행 CLI라 요청 취소가 없다"
    )]
    let mut tx = pool.begin().await?;
    let mut applied = 0;
    for entry in journal
        .entries
        .iter()
        .filter(|e| last.is_none_or(|l| e.when > l))
    {
        let path = dir.join(format!("{}.sql", entry.tag));
        let text = fs::read_to_string(&path).with_context(|| format!("{}", path.display()))?;
        for statement in text.split(BREAKPOINT).filter(|s| !s.trim().is_empty()) {
            sqlx::raw_sql(statement)
                .execute(&mut *tx)
                .await
                .with_context(|| format!("마이그레이션 {} 실패", entry.tag))?;
        }
        let hash: String = Sha256::digest(text.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        sqlx::query(
            r#"INSERT INTO "drizzle"."__drizzle_migrations" (hash, created_at) VALUES ($1, $2)"#,
        )
        .bind(hash)
        .bind(entry.when)
        .execute(&mut *tx)
        .await?;
        applied += 1;
    }
    tx.commit().await?;
    Ok(applied)
}

/// 빈 SQL 파일과 저널 항목(`NNNN_<name>`)을 만들고 SQL 파일 경로를 돌려준다.
pub fn new_migration(dir: &Path, name: &str) -> anyhow::Result<PathBuf> {
    if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        bail!("이름은 영문, 숫자, 밑줄만 쓸 수 있습니다: {name:?}");
    }
    let mut journal = read_journal(dir)?;
    let tag = format!("{:04}_{name}", journal.entries.len());
    let now = i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis())?;
    let newest = journal.entries.iter().map(|e| e.when).max().unwrap_or(0);
    let path = dir.join(format!("{tag}.sql"));
    fs::File::create_new(&path).with_context(|| format!("{}", path.display()))?;
    journal.entries.push(Entry {
        idx: journal.entries.len(),
        version: journal.version.clone(),
        when: now.max(newest + 1),
        tag,
        breakpoints: true,
    });
    fs::write(
        dir.join("meta/_journal.json"),
        serde_json::to_string_pretty(&journal)? + "\n",
    )?;
    Ok(path)
}

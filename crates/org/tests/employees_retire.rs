#![allow(clippy::unwrap_used, clippy::expect_used, clippy::disallowed_methods)]

//! `ax_org::employees::retire`(Phase 7 퇴직 처리가 부른다). TS retirement/service.ts:307-313과 같은 열을 바꾼다.

use std::{fs, path::Path};

use ax_org::employees::retire;
use serde_json::Value;
use sqlx::PgPool;
use time::{OffsetDateTime, macros::date};
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-000000000001";
const EMPLOYEE: &str = "e0000000-0000-4000-8000-000000000001";

#[sqlx::test]
async fn retire_sets_status_date_version_and_time(pool: PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::raw_sql(&format!(
        r#"INSERT INTO organizations (id, code, name) VALUES ('{ORG}', 'RT', '퇴직 검증 조직');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date, row_version)
           VALUES ('{EMPLOYEE}', 'RT-1', '퇴직 검증 사원', '{ORG}', '2020-01-01', 3);"#
    ))
    .execute(&pool)
    .await
    .unwrap();
    let id: Uuid = EMPLOYEE.parse().unwrap();
    let at = OffsetDateTime::from_unix_timestamp(1_767_225_600).unwrap();
    let mut tx = pool.begin().await.unwrap();
    retire(&mut tx, id, date!(2026 - 06 - 30), 3, at)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let row: (String, Option<String>, i32, OffsetDateTime) = sqlx::query_as(
        "SELECT status, retired_on::text, row_version, updated_at FROM employees WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        row,
        ("RETIRED".to_owned(), Some("2026-06-30".to_owned()), 4, at)
    );
}

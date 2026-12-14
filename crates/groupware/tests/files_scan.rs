#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_groupware::files::apply_scan_result`. TS `tests/integration/files.test.ts`의 `applyFileScanResult`
//! 직접 호출(삭제 뒤 늦은 검사 결과는 쓰지 않는다)을 옮기고 결과별 상태와 조건을 더한다.
//! 기대값은 TS `packages/server/files/service.ts:184-205`의 규칙이다.

use std::{fs, path::Path};

use ax_groupware::files::{ScanVerdict, apply_scan_result};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용한다.
async fn setup(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
}

/// 사원 첨부 행 하나(삭제 여부 선택).
async fn file(pool: &PgPool, state: &str, scan_status: &str, deleted: bool) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256,
                                   backend_id, object_key, state, scan_status, deleted_at)
         VALUES ($1, 'EMPLOYEE', $2, 'a.png', 1, 'image/png', repeat('0', 64), 'fs', $3, $4, $5,
                 CASE WHEN $6 THEN now() END)",
    )
    .bind(id)
    .bind(Uuid::new_v4())
    .bind(format!("2026/01/{id}"))
    .bind(state)
    .bind(scan_status)
    .bind(deleted)
    .execute(pool)
    .await
    .unwrap();
    id
}

async fn row(pool: &PgPool, id: Uuid) -> (String, String, i32) {
    sqlx::query_as("SELECT state, scan_status, row_version FROM file_objects WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test]
async fn verdicts_update_only_unscanned_quarantined_files(pool: PgPool) {
    setup(&pool).await;
    for (verdict, state, scan_status) in [
        (ScanVerdict::Clean, "AVAILABLE", "CLEAN"),
        (ScanVerdict::Failed, "QUARANTINED", "FAILED"),
        (ScanVerdict::Infected, "QUARANTINED", "INFECTED"),
    ] {
        let id = file(&pool, "QUARANTINED", "NOT_SCANNED", false).await;
        assert!(apply_scan_result(&pool, id, verdict).await.unwrap());
        assert_eq!(
            row(&pool, id).await,
            (state.to_owned(), scan_status.to_owned(), 2)
        );
        // 이미 결과가 있으면 다시 쓰지 않는다.
        assert!(
            !apply_scan_result(&pool, id, ScanVerdict::Clean)
                .await
                .unwrap()
        );
        assert_eq!(
            row(&pool, id).await,
            (state.to_owned(), scan_status.to_owned(), 2)
        );
    }
}

#[sqlx::test]
async fn late_result_after_delete_or_waiver_is_ignored(pool: PgPool) {
    setup(&pool).await;
    // 원본 시험: 격리 파일을 지운 뒤(DELETE_PENDING) 온 CLEAN은 false이고 상태가 그대로다.
    let pending = file(&pool, "DELETE_PENDING", "NOT_SCANNED", true).await;
    // 상태가 아직 격리여도 deleted_at이 있으면 쓰지 않는다.
    let deleted = file(&pool, "QUARANTINED", "NOT_SCANNED", true).await;
    let waived = file(&pool, "AVAILABLE", "WAIVED", false).await;
    let missing = Uuid::new_v4();
    for (id, expected) in [
        (pending, ("DELETE_PENDING", "NOT_SCANNED")),
        (deleted, ("QUARANTINED", "NOT_SCANNED")),
        (waived, ("AVAILABLE", "WAIVED")),
    ] {
        assert!(
            !apply_scan_result(&pool, id, ScanVerdict::Clean)
                .await
                .unwrap()
        );
        assert_eq!(
            row(&pool, id).await,
            (expected.0.to_owned(), expected.1.to_owned(), 1)
        );
    }
    assert!(
        !apply_scan_result(&pool, missing, ScanVerdict::Clean)
            .await
            .unwrap()
    );
}

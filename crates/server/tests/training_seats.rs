#![allow(clippy::unwrap_used)]
//! 교육 신청 연계 시 회차의 좌석 집계, 버전과 잠금 범위를 검증한다.
use std::path::Path;

use ax_approval::training::enrollment::{check_training_seat, reserved_seats_sql, used_seats};
use ax_kernel::db;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

async fn setup(pool: &PgPool) -> Uuid {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    ax_server::migrate::run(pool, &dir).await.unwrap();
    sqlx::raw_sql(
        "INSERT INTO education_courses (id,code,name) VALUES
             ('legacy','OLD','일반 과정'),('linked','OPEN','모집 과정');
         INSERT INTO training_courses (code,name,row_version) VALUES ('T01','좌석 검증',7);
         INSERT INTO training_offerings
             (course_id,education_course_id,enroll_from,enroll_through,starts_on,ends_on,capacity,open,row_version)
         SELECT id,'linked',current_date-2,current_date+2,current_date+3,current_date+4,1,true,13
         FROM training_courses WHERE code='T01';
         INSERT INTO organizations (code,name) VALUES ('SEAT','시험 조직');
         INSERT INTO employees (employee_no,name,org_id,hire_date)
         SELECT n,n,id,current_date-10 FROM organizations CROSS JOIN (VALUES ('E01'),('E02')) AS e(n)
         WHERE code='SEAT';"
    ).execute(pool).await.unwrap();
    sqlx::query_scalar("SELECT id FROM employees WHERE employee_no='E01'")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test]
async fn seat_counts_and_duplicate_precedence_follow_approval_status(pool: PgPool) {
    let employee = setup(&pool).await;
    let mut tx = db::begin(&pool).await.unwrap();
    assert!(
        check_training_seat(&mut tx, "legacy", employee, true)
            .await
            .unwrap()
            .is_none()
    );
    let seat = check_training_seat(&mut tx, "linked", employee, false)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(seat).unwrap(),
        json!({"offeringVersion":13,"courseVersion":7})
    );
    let other: Uuid = sqlx::query_scalar("SELECT id FROM employees WHERE employee_no='E02'")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let approval: Uuid = sqlx::query_scalar(
        "WITH actor AS (
             INSERT INTO app_users (issuer,subject,employee_id,org_id,role_code,data_scope)
             SELECT 'test','owner',id,org_id,'PURCHASE_REQUESTER','ORG' FROM employees WHERE id=$1
             RETURNING id,employee_id,org_id
         ), draft AS (
             INSERT INTO education_drafts (owner_id,course_id,reason)
             SELECT id,'linked','신청' FROM actor RETURNING id
         ), request AS (
             INSERT INTO approval_requests (kind,title,owner_id,employee_id,org_id,applicant,organization)
             SELECT 'education','신청',id,employee_id,org_id,'신청자','시험 조직' FROM actor RETURNING id
         )
         INSERT INTO education_submissions (approval_id,draft_id,course_id,course_code,course_name,reason)
         SELECT request.id,draft.id,'linked','OPEN','모집 과정','신청' FROM request CROSS JOIN draft
         RETURNING approval_id"
    ).bind(employee).fetch_one(&mut *tx).await.unwrap();
    let reserved = format!(
        "SELECT {} FROM training_offerings WHERE education_course_id='linked'",
        reserved_seats_sql()
    );
    for (status, count) in [
        ("PENDING", 1),
        ("APPROVED", 1),
        ("REJECTED", 0),
        ("WITHDRAWN", 0),
    ] {
        sqlx::query("UPDATE approval_requests SET status=$1::approval_status WHERE id=$2")
            .bind(status)
            .bind(approval)
            .execute(&mut *tx)
            .await
            .unwrap();
        assert_eq!(
            used_seats(&mut tx, "linked").await.unwrap(),
            count,
            "{status}"
        );
        let listed: i32 = sqlx::query_scalar(&reserved)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(i64::from(listed), count, "{status}");
        if count == 0 {
            assert!(
                check_training_seat(&mut tx, "linked", employee, true)
                    .await
                    .unwrap()
                    .is_some()
            );
            continue;
        }
        for (applicant, message) in [
            (employee, "이 회차에 접수 또는 승인된 신청이 있습니다."),
            (other, "교육 회차 정원이 찼습니다."),
        ] {
            let error = check_training_seat(&mut tx, "linked", applicant, true)
                .await
                .unwrap_err();
            assert_eq!(error.status.as_u16(), 409);
            assert_eq!(error.code, "CONFLICT");
            assert_eq!(error.message, message, "{status}");
        }
    }
    tx.rollback().await.unwrap();
}

// 다른 연결에서 NOWAIT로 검사해 대기 시간에 의존하지 않는다.
async fn blocked(pool: &PgPool, sql: &str) {
    let error = sqlx::query(sql).fetch_one(pool).await.unwrap_err();
    let database = error.as_database_error().unwrap();
    assert_eq!(database.code().as_deref(), Some("55P03"), "{sql}");
}

#[sqlx::test]
async fn preview_shares_the_offering_and_submission_locks_it_for_update(pool: PgPool) {
    let employee = setup(&pool).await;
    for writing in [false, true] {
        let mut tx = db::begin(&pool).await.unwrap();
        check_training_seat(&mut tx, "linked", employee, writing)
            .await
            .unwrap()
            .unwrap();
        let shared =
            "SELECT id FROM training_offerings WHERE education_course_id='linked' FOR SHARE NOWAIT";
        if writing {
            blocked(&pool, shared).await;
            blocked(&pool,"SELECT id FROM training_offerings WHERE education_course_id='linked' FOR KEY SHARE NOWAIT").await;
        } else {
            sqlx::query(shared).fetch_one(&pool).await.unwrap();
            blocked(&pool,"SELECT id FROM training_offerings WHERE education_course_id='linked' FOR NO KEY UPDATE NOWAIT").await;
        }
        sqlx::query("SELECT id FROM training_courses WHERE code='T01' FOR SHARE NOWAIT")
            .fetch_one(&pool)
            .await
            .unwrap();
        blocked(
            &pool,
            "SELECT id FROM training_courses WHERE code='T01' FOR NO KEY UPDATE NOWAIT",
        )
        .await;
        tx.rollback().await.unwrap();
    }
}

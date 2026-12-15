#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_org::organization::update`. HTTP 시험(`tests/api/organization.test.ts`)은 요청마다 권한 버전을
//! 다시 읽어 요청 시점 버전과 DB 버전이 다른 경우를 만들 수 없다. 그 경우(service.ts:290-291,
//! 295-296)를 여기서 본다. 기대값은 TS `updateOrganization`의 규칙이다.

use std::{fs, path::Path};

use ax_auth::policy;
use ax_kernel::actor::{Actor, DataScope};
use ax_org::organization::{OrganizationUpdate, update};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE: &str = "e0000000-0000-4000-8000-000000000001";
const ADMIN: &str = "d0000000-0000-4000-8000-000000000001";
const REQUEST: &str = "c0000000-0000-4000-8000-000000000001";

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
    sqlx::raw_sql(&format!(
        r#"INSERT INTO organizations (id, code, name) VALUES ('{ORG}', 'ORG', '조직');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date)
           VALUES ('{EMPLOYEE}', 'E-01', '사원', '{ORG}', '2026-01-02');
           INSERT INTO app_users (id, issuer, subject, org_id, role_code, data_scope)
           VALUES ('{ADMIN}', 'local-password', 'admin', '{ORG}', 'HR_ADMIN', 'ALL');"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn admin(authz_version: i32) -> Actor {
    Actor {
        actor_id: ADMIN.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions: policy::for_role("HR_ADMIN").permissions,
        role_code: "HR_ADMIN".to_owned(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        authz_version,
        correlation_id: Uuid::new_v4(),
    }
}

/// 본인 계정에 사원을 연결하는 요청(성공하면 권한 버전이 1 오른다).
fn self_link(row_version: i64) -> OrganizationUpdate {
    OrganizationUpdate::parse(&json!({
        "requestId": REQUEST, "kind": "account", "targetId": ADMIN,
        "employeeId": EMPLOYEE, "rowVersion": row_version
    }))
    .unwrap()
}

async fn state(pool: &PgPool) -> (Option<Uuid>, i32, i32, i64, Vec<(String, String, Value)>) {
    let (employee, row_version, authz): (Option<Uuid>, i32, i32) = sqlx::query_as(
        "SELECT employee_id, row_version, authz_version FROM app_users WHERE id = $1::uuid",
    )
    .bind(ADMIN)
    .fetch_one(pool)
    .await
    .unwrap();
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM command_results")
        .fetch_one(pool)
        .await
        .unwrap();
    let audits = sqlx::query_as(
        "SELECT action, outcome, subject_ids FROM audit_events ORDER BY occurred_at, id",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    (employee, row_version, authz, stored, audits)
}

// 요청 시점 권한 버전(1)과 잠근 계정의 버전(2)이 다르면 처음 요청도 403이고 아무것도 저장하지 않는다.
// 트랜잭션 오류라 별도 연결로 대상만 담은 DENIED 감사를 쓴다(service.ts:338-346).
#[sqlx::test]
async fn refuses_a_request_made_before_the_authz_change(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("UPDATE app_users SET authz_version = 2 WHERE id = $1::uuid")
        .bind(ADMIN)
        .execute(&pool)
        .await
        .unwrap();
    let problem = update(&pool, &admin(1), self_link(1)).await.unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "권한이 변경되었습니다")
    );
    assert_eq!(
        state(&pool).await,
        (
            None,
            1,
            2,
            0,
            vec![(
                "organization.account".to_owned(),
                "DENIED".to_owned(),
                json!([ADMIN])
            )]
        )
    );
}

// 본인 연결 성공은 권한 버전 + 1로 저장한다. 같은 요청 ID의 재전송은 저장 버전과 잠근 계정 버전만 비교하므로
// (service.ts:278-288) 어느 세션이든 저장한 응답을 받는다. 바뀌기 전 버전 세션의 새 요청은 403이다.
#[sqlx::test]
async fn self_link_stores_the_next_authz_version(pool: PgPool) {
    setup(&pool).await;
    assert_eq!(
        update(&pool, &admin(1), self_link(1)).await.unwrap(),
        json!({ "rowVersion": 2 })
    );
    let stored: i32 = sqlx::query_scalar("SELECT authz_version FROM command_results")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 2);
    assert_eq!(
        update(&pool, &admin(2), self_link(1)).await.unwrap(),
        json!({ "rowVersion": 2 })
    );
    assert_eq!(
        update(&pool, &admin(1), self_link(1)).await.unwrap(),
        json!({ "rowVersion": 2 })
    );
    let fresh = OrganizationUpdate::parse(&json!({
        "requestId": "c0000000-0000-4000-8000-000000000002", "kind": "account", "targetId": ADMIN,
        "employeeId": null, "rowVersion": 2
    }))
    .unwrap();
    let problem = update(&pool, &admin(1), fresh).await.unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "권한이 변경되었습니다")
    );
    let (employee, row_version, authz, stored, audits) = state(&pool).await;
    assert_eq!(
        (employee, row_version, authz, stored),
        (Some(EMPLOYEE.parse().unwrap()), 2, 2, 1)
    );
    let outcomes: Vec<&str> = audits
        .iter()
        .map(|(_, outcome, _)| outcome.as_str())
        .collect();
    assert_eq!(outcomes, ["SUCCESS", "DENIED"]);
    assert_eq!(audits[0].2, json!([ADMIN, EMPLOYEE]));
}

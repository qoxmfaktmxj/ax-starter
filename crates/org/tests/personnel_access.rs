#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_org::personnel`, `ax_org::hr_register`. HTTP 시험(`tests/api/personnel.test.ts`,
//! `tests/api/hr-register.test.ts`)은 요청마다 현재 역할로 권한과 권한 버전을 다시 만들어, 요청 시점 권한에서
//! 하나를 뺀 관리자나 요청 시점 버전과 DB 버전이 다른 경우를 만들 수 없다. 그 경우를 여기서 본다.
//! 기대값은 TS 원본 시험(`tests/integration/personnel.test.ts:182-226`)과 `authorize`(personnel
//! service.ts:44-71, hr-register service.ts:42-64)의 규칙이다.

use std::{fs, path::Path};

use ax_auth::policy;
use ax_kernel::actor::{Actor, DataScope, Permission};
use ax_org::{
    hr_register::{self, HrRegisterCommand, HrRegisterQuery},
    personnel::{self, PersonnelCommand, PersonnelQuery},
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-00000000000a";
const EMPLOYEE: &str = "e0000000-0000-4000-8000-000000000001";
const ADMIN: &str = "d0000000-0000-4000-8000-000000000001";
const DENIED: &str = "인사기록카드 열람 또는 처리 권한을 확인하세요.";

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

/// HR_ADMIN 요청 Actor에서 `removed` 권한을 뺀 것.
fn admin(authz_version: i32, removed: &[Permission]) -> Actor {
    let mut permissions = policy::for_role("HR_ADMIN").permissions;
    for permission in removed {
        permissions.remove(permission);
    }
    Actor {
        actor_id: ADMIN.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions,
        role_code: "HR_ADMIN".to_owned(),
        data_scope: DataScope::All,
        org_id: Some(ORG.parse().unwrap()),
        employee_id: None,
        authz_version,
        correlation_id: Uuid::new_v4(),
    }
}

fn contact() -> PersonnelCommand {
    PersonnelCommand::parse(&json!({
        "action": "create", "requestId": Uuid::new_v4().to_string(), "employeeId": EMPLOYEE,
        "source": "EMPLOYEE_STATEMENT",
        "details": { "kind": "EMERGENCY_CONTACT", "relationship": "FAMILY", "phone": "010-0000-0000" }
    }))
    .unwrap()
}

fn browse(kind: &str) -> PersonnelQuery {
    PersonnelQuery::parse(Some(&format!(
        "view=manage&kind={kind}&employeeId={EMPLOYEE}"
    )))
    .unwrap()
}

async fn audits(pool: &PgPool) -> Vec<(String, String, Value)> {
    sqlx::query_as("SELECT action, outcome, subject_ids FROM audit_events ORDER BY occurred_at, id")
        .fetch_all(pool)
        .await
        .unwrap()
}

fn status(problem: &ax_kernel::ApiProblem) -> (u16, &str, &str) {
    (
        problem.status.as_u16(),
        problem.code.as_str(),
        problem.message.as_str(),
    )
}

// 요청 시점 권한에 personnel.contact가 없으면 비상 연락처는 관리 분류가 아니다. 등록은 403(DENIED 감사),
// 승인은 처리할 수 있는 분류의 기록이 없어 404(FAILED 감사), 조회는 403이다.
#[sqlx::test]
async fn session_without_contact_cannot_handle_contacts(pool: PgPool) {
    setup(&pool).await;
    let restricted = admin(1, &[Permission::PersonnelContact]);
    let problem = personnel::change(&pool, &restricted, contact())
        .await
        .unwrap_err();
    assert_eq!(status(&problem), (403, "FORBIDDEN", DENIED));
    let created = personnel::change(&pool, &admin(1, &[]), contact())
        .await
        .unwrap();
    let approve = PersonnelCommand::parse(&json!({
        "action": "approve", "requestId": Uuid::new_v4().to_string(),
        "recordId": created["id"], "rowVersion": 1
    }))
    .unwrap();
    let problem = personnel::change(&pool, &restricted, approve.clone())
        .await
        .unwrap_err();
    assert_eq!(
        status(&problem),
        (404, "NOT_FOUND", "인사기록을 찾을 수 없습니다.")
    );
    let problem = personnel::read(&pool, &restricted, browse("EMERGENCY_CONTACT"))
        .await
        .unwrap_err();
    assert_eq!(status(&problem), (403, "FORBIDDEN", DENIED));
    let overview = serde_json::to_value(
        personnel::read(&pool, &restricted, browse("CAREER"))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(
        overview["allowedKinds"],
        json!([
            "CAREER",
            "EDUCATION",
            "CERTIFICATE",
            "REWARD",
            "DISCIPLINE",
            "MILITARY"
        ])
    );
    personnel::change(&pool, &admin(1, &[]), approve)
        .await
        .unwrap();
    assert_eq!(
        audits(&pool).await,
        vec![
            (
                "personnel.create".to_owned(),
                "DENIED".to_owned(),
                json!([])
            ),
            (
                "personnel.create".to_owned(),
                "SUCCESS".to_owned(),
                json!([EMPLOYEE, created["id"]])
            ),
            (
                "personnel.approve".to_owned(),
                "FAILED".to_owned(),
                json!([])
            ),
            (
                "personnel.approve".to_owned(),
                "SUCCESS".to_owned(),
                json!([EMPLOYEE, created["id"]])
            ),
        ]
    );
}

// personnel.military가 없으면 병역 조회는 403이고 민감 열람 감사를 쓰지 않는다. personnel.manage가 없고
// 연결된 사원도 없으면 어떤 보기도 403이다.
#[sqlx::test]
async fn session_without_military_or_manage_is_denied(pool: PgPool) {
    setup(&pool).await;
    let problem = personnel::read(
        &pool,
        &admin(1, &[Permission::PersonnelMilitary]),
        browse("MILITARY"),
    )
    .await
    .unwrap_err();
    assert_eq!(status(&problem), (403, "FORBIDDEN", DENIED));
    let problem = personnel::read(
        &pool,
        &admin(1, &[Permission::PersonnelManage]),
        browse("CAREER"),
    )
    .await
    .unwrap_err();
    assert_eq!(status(&problem), (403, "FORBIDDEN", DENIED));
    assert_eq!(audits(&pool).await, vec![]);
}

// 요청 시점 권한 버전(1)과 DB 버전(2)이 다르면 처음 요청도 403이다. 인사 기준은 DENIED 감사를 쓰고,
// 요청 시점 권한에 hr.register.manage가 없어도 같다.
#[sqlx::test]
async fn hr_register_refuses_stale_or_missing_permission(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("UPDATE app_users SET authz_version = 2 WHERE id = $1::uuid")
        .bind(ADMIN)
        .execute(&pool)
        .await
        .unwrap();
    let command = || {
        HrRegisterCommand::parse(&json!({
            "action": "createBasis", "requestId": Uuid::new_v4().to_string(),
            "kind": "GRADE", "code": "g1", "name": "직급"
        }))
        .unwrap()
    };
    let denied = (
        403,
        "FORBIDDEN",
        "인사 기준과 발령을 관리할 권한이 없습니다",
    );
    let problem = hr_register::save(&pool, &admin(1, &[]), command())
        .await
        .unwrap_err();
    assert_eq!(status(&problem), denied);
    let problem = hr_register::read(&pool, &admin(1, &[]), HrRegisterQuery::parse(None).unwrap())
        .await
        .unwrap_err();
    assert_eq!(status(&problem), denied);
    let problem = hr_register::save(&pool, &admin(2, &[Permission::HrRegisterManage]), command())
        .await
        .unwrap_err();
    assert_eq!(status(&problem), denied);
    let saved = hr_register::save(&pool, &admin(2, &[]), command())
        .await
        .unwrap();
    assert!(saved["id"].is_string());
    let personnel = personnel::change(&pool, &admin(1, &[]), contact())
        .await
        .unwrap_err();
    assert_eq!(status(&personnel), (403, "FORBIDDEN", DENIED));
    let actions: Vec<(String, String)> = audits(&pool)
        .await
        .into_iter()
        .map(|(action, outcome, _)| (action, outcome))
        .collect();
    assert_eq!(
        actions,
        [
            ("hr.register.basis.create", "DENIED"),
            ("hr.register.basis.create", "DENIED"),
            ("hr.register.basis.create", "SUCCESS"),
            ("personnel.create", "DENIED"),
        ]
        .map(|(a, o)| (a.to_owned(), o.to_owned()))
    );
}

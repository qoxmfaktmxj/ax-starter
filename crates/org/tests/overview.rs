#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_org::organization::overview`. 기대값은 TS `packages/server/organization/service.ts:55-173`
//! `getOrganizationOverview`의 규칙이다. 본인(self) 보기는 `tests/api/home.test.ts`가 Next와 HTTP로 대조한다.
//! 관리 목록(directory 보기)은 이 Task에서 Rust 경로가 없어(Task 4.1) 여기서 본다.

use std::{fs, path::Path};

use ax_auth::policy;
use ax_kernel::actor::{Actor, DataScope};
use ax_org::organization::{OverviewView, overview};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ORG_A: &str = "a0000000-0000-4000-8000-00000000000a";
const ORG_B: &str = "a0000000-0000-4000-8000-00000000000b";
const MEMBER: &str = "e0000000-0000-4000-8000-000000000001";
const MANAGER: &str = "e0000000-0000-4000-8000-000000000002";
const DELETED: &str = "e0000000-0000-4000-8000-000000000003";
const ADMIN_ID: &str = "d0000000-0000-4000-8000-000000000001";
const MEMBER_ID: &str = "d0000000-0000-4000-8000-000000000002";
const OIDC_ID: &str = "d0000000-0000-4000-8000-000000000003";
const INACTIVE_ID: &str = "d0000000-0000-4000-8000-000000000004";

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용하고 시험 조직, 사원, 계정을 넣는다.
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
        r#"INSERT INTO organizations (id, code, name, parent_id) VALUES
             ('{ORG_A}', 'ORG-B', '조직 가', NULL),
             ('{ORG_B}', 'ORG-A', '조직 나', '{ORG_A}');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date, status, deleted_at) VALUES
             ('{MEMBER}', 'E-02', '사원', '{ORG_A}', '2026-01-02', 'ACTIVE', NULL),
             ('{MANAGER}', 'E-01', '조직장', '{ORG_A}', '2026-01-02', 'ACTIVE', NULL),
             ('{DELETED}', 'E-00', '삭제 사원', '{ORG_A}', '2026-01-02', 'ACTIVE', now());
           UPDATE organizations SET manager_employee_id = '{MANAGER}' WHERE id = '{ORG_A}';
           INSERT INTO app_users (id, issuer, subject, employee_id, org_id, active, role_code, data_scope) VALUES
             ('{ADMIN_ID}', 'local-password', 'b-admin', NULL, '{ORG_A}', 1, 'HR_ADMIN', 'ALL'),
             ('{MEMBER_ID}', 'local-password', 'c-member', '{MEMBER}', '{ORG_A}', 1, 'ORG_MANAGER', 'ORG'),
             ('{OIDC_ID}', 'http://oidc.invalid', 'a-sso', NULL, NULL, 1, 'ORG_MANAGER', 'ORG'),
             ('{INACTIVE_ID}', 'local-password', 'd-off', NULL, '{ORG_A}', 0, 'HR_ADMIN', 'ALL');"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn actor(id: &str, role: &str, scope: DataScope) -> Actor {
    Actor {
        actor_id: id.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions: policy::for_role(role).permissions,
        role_code: role.to_owned(),
        data_scope: scope,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

fn admin() -> Actor {
    actor(ADMIN_ID, "HR_ADMIN", DataScope::All)
}

fn member() -> Actor {
    actor(MEMBER_ID, "ORG_MANAGER", DataScope::Org)
}

async fn view(pool: &PgPool, actor: &Actor, view: OverviewView) -> Value {
    serde_json::to_value(overview(pool, actor, view).await.unwrap()).unwrap()
}

async fn assign(pool: &PgPool, code: &str, starts_on: &str, cancelled: bool) {
    let cancel = if cancelled {
        format!("now(), '{ADMIN_ID}'")
    } else {
        "NULL, NULL".to_owned()
    };
    sqlx::raw_sql(&format!(
        r#"INSERT INTO hr_corporations (code, name) VALUES ('{code}', '법인 {code}');
           INSERT INTO hr_corporation_assignments (org_id, corporation_id, starts_on, reason, registered_by, cancelled_at, cancelled_by)
           SELECT '{ORG_A}', id, {starts_on}, '시험', '{ADMIN_ID}', {cancel} FROM hr_corporations WHERE code = '{code}';"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

#[sqlx::test]
async fn self_view_reads_own_employee_organization_and_manager(pool: PgPool) {
    setup(&pool).await;
    let body = view(&pool, &member(), OverviewView::SelfOnly).await;
    assert_eq!(
        body,
        json!({
            "self": {
                "employee": { "id": MEMBER, "employeeNo": "E-02", "name": "사원", "orgId": ORG_A, "status": "ACTIVE" },
                "organization": { "id": ORG_A, "code": "ORG-B", "name": "조직 가", "parentId": null },
                "manager": { "id": MANAGER, "employeeNo": "E-01", "name": "조직장", "orgId": ORG_A, "status": "ACTIVE" },
            },
            "management": null,
        })
    );
    // 사원이 없는 계정은 모두 null이고 corporation 키가 없다.
    assert_eq!(
        view(&pool, &admin(), OverviewView::SelfOnly).await,
        json!({ "self": { "employee": null, "organization": null, "manager": null }, "management": null })
    );
}

#[sqlx::test]
async fn corporation_is_latest_active_assignment_on_business_date(pool: PgPool) {
    setup(&pool).await;
    // 업무 시간대(Asia/Seoul) 오늘 시작은 포함하고 내일 시작과 취소한 배정은 빠진다.
    assign(&pool, "C-OLD", "'2000-01-01'", false).await;
    assign(
        &pool,
        "C-TODAY",
        "(now() AT TIME ZONE 'Asia/Seoul')::date",
        false,
    )
    .await;
    assign(
        &pool,
        "C-TOMORROW",
        "(now() AT TIME ZONE 'Asia/Seoul')::date + 1",
        false,
    )
    .await;
    assign(&pool, "C-CANCELLED", "'2001-01-01'", true).await;
    let body = view(&pool, &member(), OverviewView::SelfOnly).await;
    assert_eq!(
        body["self"]["corporation"],
        json!({ "code": "C-TODAY", "name": "법인 C-TODAY" })
    );
}

#[sqlx::test]
async fn directory_lists_management_only_for_all_scope_org_managers(pool: PgPool) {
    setup(&pool).await;
    let body = view(&pool, &admin(), OverviewView::Directory).await;
    // 계정은 subject, issuer 순, 조직은 code 순, 사원은 삭제 제외 employee_no 순이다.
    assert_eq!(
        body["management"],
        json!({
            "accounts": [
                { "id": OIDC_ID, "subject": "a-sso", "provider": "oidc", "orgId": null, "employeeId": null, "active": true, "rowVersion": 1 },
                { "id": ADMIN_ID, "subject": "b-admin", "provider": "password", "orgId": ORG_A, "employeeId": null, "active": true, "rowVersion": 1 },
                { "id": MEMBER_ID, "subject": "c-member", "provider": "password", "orgId": ORG_A, "employeeId": MEMBER, "active": true, "rowVersion": 1 },
                { "id": INACTIVE_ID, "subject": "d-off", "provider": "password", "orgId": ORG_A, "employeeId": null, "active": false, "rowVersion": 1 },
            ],
            "organizations": [
                { "id": ORG_B, "code": "ORG-A", "name": "조직 나", "parentId": ORG_A, "managerEmployeeId": null, "rowVersion": 1 },
                { "id": ORG_A, "code": "ORG-B", "name": "조직 가", "parentId": null, "managerEmployeeId": MANAGER, "rowVersion": 1 },
            ],
            "employees": [
                { "id": MANAGER, "employeeNo": "E-01", "name": "조직장", "orgId": ORG_A, "status": "ACTIVE" },
                { "id": MEMBER, "employeeNo": "E-02", "name": "사원", "orgId": ORG_A, "status": "ACTIVE" },
            ],
        })
    );
    // self 보기, org.manage가 없는 역할, 요청 시점이나 현재 범위가 ALL이 아니면 관리 목록이 없다.
    assert_eq!(
        view(&pool, &admin(), OverviewView::SelfOnly).await["management"],
        Value::Null
    );
    assert_eq!(
        view(&pool, &member(), OverviewView::Directory).await["management"],
        Value::Null
    );
    let org_session = actor(ADMIN_ID, "HR_ADMIN", DataScope::Org);
    assert_eq!(
        view(&pool, &org_session, OverviewView::Directory).await["management"],
        Value::Null
    );
    sqlx::query("UPDATE app_users SET data_scope = 'ORG' WHERE id = $1")
        .bind(ADMIN_ID.parse::<Uuid>().unwrap())
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        view(&pool, &admin(), OverviewView::Directory).await["management"],
        Value::Null
    );
}

#[sqlx::test]
async fn rejects_without_current_emp_read(pool: PgPool) {
    setup(&pool).await;
    let message = "인사 정보를 조회할 권한이 없습니다";
    let mut stale = member();
    stale.authz_version = 2;
    let mut no_session_grant = member();
    no_session_grant.permissions.clear();
    let cases = [
        actor(INACTIVE_ID, "HR_ADMIN", DataScope::All),
        actor(MEMBER_ID, "SALES_MANAGER", DataScope::Org),
        stale,
        no_session_grant,
        actor(&Uuid::new_v4().to_string(), "HR_ADMIN", DataScope::All),
    ];
    for actor in cases {
        let problem = overview(&pool, &actor, OverviewView::SelfOnly)
            .await
            .unwrap_err();
        assert_eq!(
            (problem.status.as_u16(), problem.message.as_str()),
            (403, message)
        );
    }
    // 현재 역할 정책에 emp.read가 없으면(역할 변경) 요청 시점 권한이 있어도 403이다.
    sqlx::query("UPDATE app_users SET role_code = 'SALES_MANAGER' WHERE id = $1")
        .bind(MEMBER_ID.parse::<Uuid>().unwrap())
        .execute(&pool)
        .await
        .unwrap();
    let problem = overview(&pool, &member(), OverviewView::SelfOnly)
        .await
        .unwrap_err();
    assert_eq!(problem.message, message);
}

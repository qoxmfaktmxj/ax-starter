#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_auth::accounts::{home_mode, set_home_mode}`. 기대값은 TS `tests/integration/home-mode.test.ts`
//! (원본은 Task 10.4까지 둔다)와 `packages/server/home/service.ts` `currentAccount`의 조건이다:
//! 요청 시점 권한 버전의 활성 계정만 읽고 쓰며, 아니면 403이고 값은 그대로다.

use std::{fs, path::Path};

use ax_auth::{
    accounts::{HomeMode, home_mode, set_home_mode},
    policy,
};
use ax_kernel::actor::{Actor, DataScope};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

const MEMBER: &str = "d0000000-0000-4000-8000-000000000001";
const CHANGED: &str = "업무 계정 정보가 변경되었습니다";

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
        "INSERT INTO app_users (id, issuer, subject, role_code, data_scope)
         VALUES ('{MEMBER}', 'local-password', 'member', 'ORG_MANAGER', 'ORG')"
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn member() -> Actor {
    Actor {
        actor_id: MEMBER.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions: policy::for_role("ORG_MANAGER").permissions,
        role_code: "ORG_MANAGER".to_owned(),
        data_scope: DataScope::Org,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

async fn stored(pool: &PgPool) -> String {
    sqlx::query_scalar("SELECT home_mode::text FROM app_users WHERE id = $1::uuid")
        .bind(MEMBER)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn assert_refused(pool: &PgPool, actor: &Actor) {
    for problem in [
        home_mode(pool, actor).await.unwrap_err(),
        set_home_mode(pool, actor, HomeMode::Portal)
            .await
            .unwrap_err(),
    ] {
        assert_eq!(
            (problem.status.as_u16(), problem.message.as_str()),
            (403, CHANGED)
        );
    }
    assert_eq!(stored(pool).await, "work");
}

#[sqlx::test]
async fn reads_and_writes_the_current_active_account(pool: PgPool) {
    setup(&pool).await;
    let actor = member();
    assert_eq!(home_mode(&pool, &actor).await.unwrap(), HomeMode::Work);
    assert_eq!(
        set_home_mode(&pool, &actor, HomeMode::Portal)
            .await
            .unwrap(),
        HomeMode::Portal
    );
    assert_eq!(home_mode(&pool, &actor).await.unwrap(), HomeMode::Portal);
    assert_eq!(stored(&pool).await, "portal");
}

// 원본 home-mode.test.ts:50-57("refuses reads and writes after the account is deactivated").
#[sqlx::test]
async fn refuses_reads_and_writes_after_deactivation(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("UPDATE app_users SET active = 0 WHERE id = $1::uuid")
        .bind(MEMBER)
        .execute(&pool)
        .await
        .unwrap();
    assert_refused(&pool, &member()).await;
}

// 요청 뒤 역할이나 범위가 바뀌어 권한 버전이 오른 계정(currentAccount의 authzVersion 조건).
#[sqlx::test]
async fn refuses_reads_and_writes_with_a_stale_authz_version(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("UPDATE app_users SET authz_version = 2 WHERE id = $1::uuid")
        .bind(MEMBER)
        .execute(&pool)
        .await
        .unwrap();
    assert_refused(&pool, &member()).await;
}

// organization/service.ts:235-242: 사원 연결은 행 버전을 기대값 + 1로, 권한 버전을 1 올린다.
#[sqlx::test]
async fn link_employee_sets_the_employee_and_bumps_versions(pool: PgPool) {
    setup(&pool).await;
    sqlx::raw_sql(
        "INSERT INTO organizations (id, code, name) VALUES ('a0000000-0000-4000-8000-00000000000a', 'ORG', '조직');
         INSERT INTO employees (id, employee_no, name, org_id, hire_date)
         VALUES ('e0000000-0000-4000-8000-000000000001', 'E-1', '사원', 'a0000000-0000-4000-8000-00000000000a', '2026-01-02');",
    )
    .execute(&pool)
    .await
    .unwrap();
    let account: Uuid = MEMBER.parse().unwrap();
    let employee: Uuid = "e0000000-0000-4000-8000-000000000001".parse().unwrap();
    let read = || async {
        sqlx::query_as::<_, (Option<Uuid>, i32, i32)>(
            "SELECT employee_id, row_version, authz_version FROM app_users WHERE id = $1",
        )
        .bind(account)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    ax_auth::accounts::link_employee(&mut tx, account, Some(employee), 1)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(read().await, (Some(employee), 2, 2));
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    ax_auth::accounts::link_employee(&mut tx, account, None, 2)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(read().await, (None, 3, 3));
}

// 퇴직 처리 뒤 계정을 다시 활성화해도 퇴직 전 세션으로는 접속하지 못해야 한다.
#[sqlx::test]
async fn deactivation_removes_only_the_linked_accounts_sessions(pool: PgPool) {
    setup(&pool).await;
    sqlx::raw_sql(
        r#"INSERT INTO organizations (id, code, name) VALUES ('a0000000-0000-4000-8000-00000000000a', 'ORG', '조직');
         INSERT INTO employees (id, employee_no, name, org_id, hire_date)
         VALUES ('e0000000-0000-4000-8000-000000000001', 'E-1', '사원', 'a0000000-0000-4000-8000-00000000000a', '2026-01-02');
         UPDATE app_users SET employee_id = 'e0000000-0000-4000-8000-000000000001' WHERE subject = 'member';
         INSERT INTO app_users (id, issuer, subject, role_code, data_scope, employee_id)
         VALUES ('d0000000-0000-4000-8000-000000000002', 'http://oidc.invalid/default', 'sso-sub', 'EMPLOYEE', 'SELF', 'e0000000-0000-4000-8000-000000000001'),
                ('d0000000-0000-4000-8000-000000000003', 'local-password', 'other', 'EMPLOYEE', 'SELF', NULL);
         INSERT INTO "user" (id, name, email, username, created_at, updated_at)
         VALUES ('member', 'member', 'member@example.invalid', 'member', now(), now()),
                ('sso', 'sso', 'sso@example.invalid', NULL, now(), now()),
                ('other', 'other', 'other@example.invalid', 'other', now(), now());
         INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
         VALUES ('member', 'member', 'credential', 'member', now()),
                ('sso', 'sso-sub', 'local-oidc', 'sso', now()),
                ('other', 'other', 'credential', 'other', now());
         INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at)
         SELECT id, id, id, now() + interval '1 day', now(), now() FROM "user";"#,
    )
    .execute(&pool)
    .await
    .unwrap();
    let mut tx = ax_kernel::db::begin(&pool).await.unwrap();
    ax_auth::accounts::deactivate_employee_accounts(
        &mut tx,
        "e0000000-0000-4000-8000-000000000001".parse().unwrap(),
        &[
            MEMBER.parse().unwrap(),
            "d0000000-0000-4000-8000-000000000002".parse().unwrap(),
        ],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let left: Vec<String> = sqlx::query_scalar("SELECT user_id FROM session ORDER BY user_id")
        .fetch_all(&pool)
        .await
        .unwrap();
    assert_eq!(left, ["other"]);
}

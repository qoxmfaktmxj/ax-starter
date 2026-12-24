#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax-server seed`(TS `scripts/seed.ts`, `scripts/business-fixtures.ts`)와 같은 행과 멱등성.

use std::path::Path;

use ax_auth::password;
use ax_kernel::Config;
use ax_server::{migrate, seed};
use sqlx::PgPool;

const PASSWORD: &str = "unit-test-fixture-pass";

fn config(profile: &str) -> Config {
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some(profile.to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        _ => None,
    })
    .unwrap()
}

async fn migrated(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    migrate::run(pool, &dir).await.unwrap();
}

async fn count(pool: &PgPool, table: &str) -> i64 {
    sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn credentials(pool: &PgPool) -> Vec<(String, Option<String>, String)> {
    sqlx::query_as(
        r#"SELECT id, password, updated_at::text FROM account WHERE provider_id = 'credential' ORDER BY id"#,
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

#[sqlx::test]
async fn seeds_same_rows_as_ts(pool: PgPool) {
    migrated(&pool).await;
    seed::apply(&pool, &config("test"), false, Some(PASSWORD))
        .await
        .unwrap();
    for (table, expected) in [
        ("education_courses", 24),
        ("organizations", 2),
        ("employees", 24),
        ("payroll_profiles", 24),
        ("approval_policies", 2),
        ("approval_policy_versions", 2),
        ("approval_policy_steps", 4),
        ("purchase_items", 2),
        ("purchase_suppliers", 2),
        ("app_users", 19),
        (r#""user""#, 12),
        ("account", 12),
        ("finance_accounts", 15),
    ] {
        assert_eq!(count(&pool, table).await, expected, "{table}");
    }
    let rows = credentials(&pool).await;
    assert_eq!(rows.len(), 12);
    for (id, hash, _) in rows {
        assert!(password::verify(PASSWORD, &hash.unwrap()), "{id}");
    }
    // TS는 번호를 십진 문자열 그대로 UUID 끝에 쓴다(E010은 ...0010).
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id::text FROM employees WHERE employee_no IN ('E009', 'E010', 'E024') ORDER BY employee_no",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        ids,
        [
            "00000000-0000-4000-8000-000000000009",
            "00000000-0000-4000-8000-000000000010",
            "00000000-0000-4000-8000-000000000024",
        ]
    );
    let manager: Option<String> =
        sqlx::query_scalar("SELECT manager_employee_id::text FROM organizations WHERE code = 'A'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        manager.as_deref(),
        Some("00000000-0000-4000-8000-000000000002")
    );
}

#[sqlx::test]
async fn test_profile_uses_hire_date_and_local_never_backdates(pool: PgPool) {
    migrated(&pool).await;
    seed::apply(&pool, &config("local"), false, Some(PASSWORD))
        .await
        .unwrap();
    let backdated: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM payroll_profiles p JOIN employees e ON e.id = p.employee_id \
         WHERE p.effective_from < e.hire_date \
            OR p.effective_from < (now() AT TIME ZONE 'Asia/Seoul')::date",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(backdated, 0);
}

#[sqlx::test]
async fn reseed_keeps_rows_and_passwords_valid(pool: PgPool) {
    migrated(&pool).await;
    let cfg = config("test");
    seed::apply(&pool, &cfg, false, Some(PASSWORD))
        .await
        .unwrap();
    let before = count(&pool, "app_users").await;
    seed::apply(&pool, &cfg, false, Some(PASSWORD))
        .await
        .unwrap();
    assert_eq!(count(&pool, "app_users").await, before);
    assert_eq!(count(&pool, "payroll_profiles").await, 24);
    assert_eq!(count(&pool, "approval_policy_versions").await, 2);
    assert_eq!(credentials(&pool).await.len(), 12);
    for (id, hash, _) in credentials(&pool).await {
        assert!(password::verify(PASSWORD, &hash.unwrap()), "{id}");
    }
}

#[sqlx::test]
async fn business_leaves_existing_accounts_untouched(pool: PgPool) {
    migrated(&pool).await;
    let cfg = config("test");
    seed::apply(&pool, &cfg, false, Some(PASSWORD))
        .await
        .unwrap();
    let before = credentials(&pool).await;
    seed::apply(&pool, &cfg, true, Some(PASSWORD))
        .await
        .unwrap();
    assert_eq!(credentials(&pool).await, before);
    assert_eq!(count(&pool, "finance_accounts").await, 15);
    assert_eq!(count(&pool, "app_users").await, 19);
}

#[sqlx::test]
async fn business_needs_base_org(pool: PgPool) {
    migrated(&pool).await;
    let error = seed::apply(&pool, &config("test"), true, Some(PASSWORD))
        .await
        .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("기본 가상 조직 시드를 먼저 적용하세요.")
    );
    assert_eq!(count(&pool, "finance_accounts").await, 0);
}

#[sqlx::test]
async fn refuses_outside_fixture_profile_and_weak_password(pool: PgPool) {
    migrated(&pool).await;
    let production = Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("production".to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "APP_ORIGIN" => Some("https://example.invalid".to_owned()),
        "OIDC_ISSUER" => Some("https://oidc.invalid/default".to_owned()),
        "OIDC_CLIENT_SECRET" => Some("x".to_owned()),
        "BETTER_AUTH_SECRET" => Some("x".repeat(32)),
        _ => None,
    })
    .unwrap();
    for business in [false, true] {
        let error = seed::apply(&pool, &production, business, Some(PASSWORD))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("local/test"), "{error}");
    }
    for weak in [None, Some("short")] {
        for business in [false, true] {
            assert!(
                seed::apply(&pool, &config("test"), business, weak)
                    .await
                    .is_err()
            );
        }
    }
    assert_eq!(count(&pool, "organizations").await, 0);
}

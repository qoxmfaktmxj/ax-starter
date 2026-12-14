#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 요청 컨텍스트(TS `packages/server/auth/context.ts` `resolveRequestContext`) 동등성.
//! 시험 데이터와 기대값은 `tests/integration/request-context.test.ts`와 같은 fixture를 쓴다.

use std::{fs, path::Path};

use ax_auth::{context, cookie, policy};
use ax_kernel::{
    Config,
    actor::{DataScope, Permission},
};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

const SECRET: &str = "context-test-secret-0123456789abcdef";
const ISSUER: &str = "http://oidc.invalid/default";
const REQUEST_ID: &str = "0b9c6a52-3d1f-4c39-9f43-8f6f5d2f0c11";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    token: String,
    actor_id: Option<Uuid>,
    status: Option<u16>,
    code: Option<String>,
    message: Option<String>,
}

fn config() -> Config {
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(SECRET.to_owned()),
        "OIDC_ISSUER" => Some(ISSUER.to_owned()),
        _ => None,
    })
    .unwrap()
}

fn fixture(name: &str) -> String {
    fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures")
            .join(name),
    )
    .unwrap()
}

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용하고 시험 데이터를 넣는다.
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
    let scenario = fixture("context-scenario.sql").replace("{{OIDC_ISSUER}}", ISSUER);
    sqlx::raw_sql(&scenario).execute(pool).await.unwrap();
}

fn headers(name: header::HeaderName, value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(name, HeaderValue::from_str(value).unwrap());
    headers.insert("x-request-id", HeaderValue::from_static(REQUEST_ID));
    headers
}

fn bearer(token: &str) -> HeaderMap {
    headers(header::AUTHORIZATION, &format!("Bearer {token}"))
}

#[sqlx::test]
async fn shared_cases_match_ts(pool: PgPool) {
    setup(&pool).await;
    let cases: Vec<Case> = serde_json::from_str(&fixture("context-cases.json")).unwrap();
    assert_eq!(cases.len(), 9);
    for case in cases {
        let result = context::resolve(&pool, &bearer(&case.token), &config()).await;
        match case.actor_id {
            Some(expected) => {
                let actor = result.unwrap_or_else(|problem| panic!("{}: {problem}", case.name));
                assert_eq!(actor.actor_id, expected, "{}", case.name);
            }
            None => {
                let problem = result
                    .err()
                    .unwrap_or_else(|| panic!("{}: 거부되어야 합니다", case.name));
                assert_eq!(Some(problem.status.as_u16()), case.status, "{}", case.name);
                assert_eq!(
                    Some(problem.code.as_str()),
                    case.code.as_deref(),
                    "{}",
                    case.name
                );
                assert_eq!(
                    Some(problem.message.as_str()),
                    case.message.as_deref(),
                    "{}",
                    case.name
                );
                assert_eq!(
                    problem.correlation_id.to_string(),
                    REQUEST_ID,
                    "{}",
                    case.name
                );
            }
        }
    }
}

#[sqlx::test]
async fn actor_carries_session_role_and_request_id(pool: PgPool) {
    setup(&pool).await;
    let actor = context::resolve(&pool, &bearer("ctx-token-a"), &config())
        .await
        .unwrap();
    assert_eq!(actor.user_id, "ctx-user-a");
    assert_eq!(actor.session_id, "ctx-session-a");
    assert_eq!(actor.role_code, "PURCHASER");
    assert_eq!(actor.data_scope, DataScope::SelfOnly);
    assert_eq!(actor.org_id, None);
    assert_eq!(actor.employee_id, None);
    assert_eq!(actor.authz_version, 4);
    assert_eq!(actor.permissions, policy::for_role("PURCHASER").permissions);
    assert!(actor.permissions.contains(&Permission::PurchaseOrderCreate));
    assert_eq!(actor.correlation_id.to_string(), REQUEST_ID);
}

#[sqlx::test]
async fn signed_cookie_session_resolves_and_missing_session_is_401(pool: PgPool) {
    setup(&pool).await;
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, updated_at) \
         VALUES ('ctx-web-b', 'ctx-web-b', 'ctx-user-b', \
                 (now() AT TIME ZONE 'UTC') + interval '6 days 12 hours', now() AT TIME ZONE 'UTC')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let signed = cookie::sign("ctx-web-b", SECRET);
    let actor = context::resolve(
        &pool,
        &headers(
            header::COOKIE,
            &format!("better-auth.session_token={signed}"),
        ),
        &config(),
    )
    .await
    .unwrap();
    assert_eq!(
        actor.actor_id.to_string(),
        "c0000000-0000-4000-8000-000000000004"
    );
    assert_eq!(actor.session_id, "ctx-web-b");

    let mut anonymous = HeaderMap::new();
    anonymous.insert("x-request-id", HeaderValue::from_static(REQUEST_ID));
    let problem = context::resolve(&pool, &anonymous, &config())
        .await
        .unwrap_err();
    assert_eq!(problem.status, StatusCode::UNAUTHORIZED);
    assert_eq!(problem.code, "UNAUTHENTICATED");
    assert_eq!(problem.message, "로그인이 필요합니다");
    // 데스크톱이 아닌 세션 토큰을 Bearer로 보내면 쿠키와 같은 세션이어도 401이다.
    let problem = context::resolve(&pool, &bearer("ctx-web-b"), &config())
        .await
        .unwrap_err();
    assert_eq!(problem.status, StatusCode::UNAUTHORIZED);
}

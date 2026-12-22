#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 공통 조회 라우터 시험. 기대값은 Next 기준선(`tests/api/me.test.ts`, 기록 `me.jsonl`)과
//! TS `apps/web/app/api/{me,runtime-config,health,desktop-reviewer}/route.ts`에서 잰 값이다.
//! SSO 왕복과 Next와의 기록 비교는 `tests/api/me.test.ts`를 `AX_RECORD_SIDE=rust`로 돌려 확인한다.

use std::{fs, path::Path, path::PathBuf, sync::Arc};

use ax_auth::{cookie, policy};
use ax_kernel::{Config, layers, time::DbTime};
use axum::{
    Router,
    body::Body,
    extract::FromRef,
    http::{Request, StatusCode, header},
    response::Response,
};
use http_body_util::BodyExt as _;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt as _;
use uuid::Uuid;

const SECRET: &str = "groupware-me-test-secret-0123456789abcdef";
const ISSUER: &str = "https://oidc.invalid/default";

#[derive(Clone, FromRef)]
struct State {
    db: PgPool,
    config: Arc<Config>,
}

/// 시험마다 따로 쓰는 저장소 루트. 끝나면 지운다.
struct FileRoot(PathBuf);

impl FileRoot {
    fn new(marker: bool) -> Self {
        let root = std::env::temp_dir().join(format!("ax-groupware-me-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        if marker {
            fs::write(root.join(".ax-storage-marker"), b"").unwrap();
        }
        Self(root)
    }
}

impl Drop for FileRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn config(profile: &str, file_root: &Path) -> Config {
    let file_root = file_root.to_str().unwrap().to_owned();
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some(profile.to_owned()),
        "APP_ORIGIN" if profile == "production" => Some("https://portal.invalid".to_owned()),
        "APP_ORIGIN" => Some("http://portal:8080".to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(SECRET.to_owned()),
        "OIDC_CLIENT_SECRET" => Some("unused".to_owned()),
        "OIDC_ISSUER" => Some(ISSUER.to_owned()),
        "FILE_ROOT" => Some(file_root.clone()),
        _ => None,
    })
    .unwrap()
}

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용하고 시험 계정을 넣는다.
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
        r#"INSERT INTO "user" (id, name, email, username) VALUES
             ('me-pw', 'me-pw', 'me-pw@example.invalid', 'me-pw'),
             ('me-pw-inactive', 'me-pw-inactive', 'me-pw-inactive@example.invalid', 'me-pw-inactive'),
             ('me-sso', 'me-sso', 'me-sso@example.invalid', NULL),
             ('me-sso-inactive', 'me-sso-inactive', 'me-sso-inactive@example.invalid', NULL),
             ('me-sso-unknown', 'me-sso-unknown', 'me-sso-unknown@example.invalid', NULL);
           INSERT INTO account (id, account_id, provider_id, user_id, updated_at) VALUES
             ('me-pw-cred', 'me-pw', 'credential', 'me-pw', now()),
             ('me-pw-inactive-cred', 'me-pw-inactive', 'credential', 'me-pw-inactive', now()),
             ('me-sso-oidc', 'me-sub', 'local-oidc', 'me-sso', now()),
             ('me-sso-inactive-oidc', 'me-sub-inactive', 'local-oidc', 'me-sso-inactive', now()),
             ('me-sso-unknown-oidc', 'me-sub-unknown', 'local-oidc', 'me-sso-unknown', now());
           INSERT INTO app_users (id, issuer, subject, active, role_code, data_scope) VALUES
             ('d0000000-0000-4000-8000-000000000001', 'local-password', 'me-pw', 1, 'HR_ADMIN', 'ALL'),
             ('d0000000-0000-4000-8000-000000000002', 'local-password', 'me-pw-inactive', 0, 'ORG_MANAGER', 'ORG'),
             ('d0000000-0000-4000-8000-000000000003', '{ISSUER}', 'me-sub', 1, 'ORG_MANAGER', 'ORG'),
             ('d0000000-0000-4000-8000-000000000004', '{ISSUER}', 'me-sub-inactive', 0, 'ORG_MANAGER', 'ORG');"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

/// 세션을 만들고 서명한 세션 쿠키를 돌려준다.
async fn session(pool: &PgPool, user: &str, expires_in: Duration, desktop: bool) -> String {
    let token = format!("{user}-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, updated_at, desktop_authorized)
         VALUES ($1, $1, $2, $3, $4, $5)",
    )
    .bind(&token)
    .bind(user)
    .bind(DbTime(OffsetDateTime::now_utc() + expires_in))
    .bind(DbTime(OffsetDateTime::now_utc() - Duration::days(1)))
    .bind(desktop)
    .execute(pool)
    .await
    .unwrap();
    format!("better-auth.session_token={}", cookie::sign(&token, SECRET))
}

async fn browser(pool: &PgPool, user: &str) -> String {
    session(pool, user, Duration::days(7), false).await
}

fn app(pool: &PgPool, config: Config) -> Router {
    layers::standard(Router::from(ax_groupware::router())).with_state(State {
        db: pool.clone(),
        config: Arc::new(config),
    })
}

async fn send(app: &Router, method: &str, path: &str, headers: &[(&str, &str)]) -> Response {
    let mut request = Request::builder().method(method).uri(path);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    app.clone()
        .oneshot(request.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn json_body(response: Response) -> Value {
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

fn content_type(response: &Response) -> Option<&str> {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .map(|value| value.to_str().unwrap())
}

#[sqlx::test]
async fn me_returns_role_policy_and_scope(pool: PgPool) {
    setup(&pool).await;
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    let cookie = browser(&pool, "me-pw").await;
    let response = send(&app, "GET", "/api/me", &[("cookie", &cookie)]).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(content_type(&response), Some("application/json"));
    assert!(response.headers().get(header::SET_COOKIE).is_none());
    let policy = policy::for_role("HR_ADMIN");
    assert_eq!(
        json_body(response).await,
        json!({
            "actorId": "d0000000-0000-4000-8000-000000000001",
            "permissions": policy::ordered_permissions("HR_ADMIN"),
            "fields": policy.field_grants,
            "dataScope": "ALL",
        })
    );

    let cookie = browser(&pool, "me-sso").await;
    let response = send(&app, "GET", "/api/me", &[("cookie", &cookie)]).await;
    let body = json_body(response).await;
    assert_eq!(body["actorId"], "d0000000-0000-4000-8000-000000000003");
    assert_eq!(body["dataScope"], "ORG");
    assert_eq!(
        body["fields"],
        json!(policy::for_role("ORG_MANAGER").field_grants)
    );
}

#[sqlx::test]
async fn me_rejects_like_resolve_request_context(pool: PgPool) {
    setup(&pool).await;
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    let inactive = browser(&pool, "me-pw-inactive").await;
    let unknown = browser(&pool, "me-sso-unknown").await;
    let cases = [
        (None, 401, "UNAUTHENTICATED", "로그인이 필요합니다"),
        (
            Some(inactive.as_str()),
            403,
            "FORBIDDEN",
            "활성화된 업무 계정이 아닙니다",
        ),
        (
            Some(unknown.as_str()),
            403,
            "FORBIDDEN",
            "업무 계정이 없습니다",
        ),
    ];
    for (cookie, status, code, message) in cases {
        let headers: Vec<(&str, &str)> = cookie.map(|c| ("cookie", c)).into_iter().collect();
        let response = send(&app, "GET", "/api/me", &headers).await;
        assert_eq!(response.status().as_u16(), status, "{message}");
        assert!(response.headers().get(header::SET_COOKIE).is_none());
        let request_id = response.headers()["x-request-id"]
            .to_str()
            .unwrap()
            .to_owned();
        let body = json_body(response).await;
        assert_eq!(
            body,
            json!({ "code": code, "message": message, "correlationId": request_id })
        );
    }
}

#[sqlx::test]
async fn me_refreshes_due_session_in_db_without_set_cookie(pool: PgPool) {
    setup(&pool).await;
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    // 만료가 6일에서 1분 모자라면 updateAge(1일)가 지나 갱신 대상이다.
    let cookie = session(
        &pool,
        "me-pw",
        Duration::days(6) - Duration::minutes(1),
        false,
    )
    .await;
    let response = send(&app, "GET", "/api/me", &[("cookie", &cookie)]).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get(header::SET_COOKIE).is_none());
    let expires_at: DbTime =
        sqlx::query_scalar("SELECT expires_at FROM session WHERE user_id = 'me-pw'")
            .fetch_one(&pool)
            .await
            .unwrap();
    let expected = OffsetDateTime::now_utc() + Duration::days(7);
    assert!((expires_at.0 - expected).abs() < Duration::minutes(1));
}

#[sqlx::test]
async fn runtime_config_reveals_profile_only_for_fixture_profiles(pool: PgPool) {
    let root = FileRoot::new(true);
    for (profile, expected) in [
        ("test", json!({ "brand": "AX Starter", "profile": "test" })),
        (
            "local",
            json!({ "brand": "AX Starter", "profile": "local" }),
        ),
        ("production", json!({ "brand": "AX Starter" })),
    ] {
        let app = app(&pool, config(profile, &root.0));
        let response = send(&app, "GET", "/api/runtime-config", &[]).await;
        assert_eq!(response.status(), StatusCode::OK, "{profile}");
        assert_eq!(json_body(response).await, expected, "{profile}");
    }
}

#[sqlx::test]
async fn health_live_and_ready(pool: PgPool) {
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    let response = send(&app, "GET", "/api/health/live", &[]).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await, json!({ "status": "ok" }));
    let response = send(&app, "GET", "/api/health/ready", &[]).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(content_type(&response), Some("application/json"));
    assert_eq!(json_body(response).await, json!({ "status": "ready" }));
}

#[sqlx::test]
async fn health_ready_is_503_without_a_valid_storage_marker(pool: PgPool) {
    let missing_marker = FileRoot::new(false);
    let marker_is_dir = FileRoot::new(false);
    fs::create_dir(marker_is_dir.0.join(".ax-storage-marker")).unwrap();
    let missing_root = missing_marker.0.join("absent");
    for root in [&missing_marker.0, &marker_is_dir.0, &missing_root] {
        let app = app(&pool, config("test", root));
        let response = send(&app, "GET", "/api/health/ready", &[]).await;
        assert_eq!(
            response.status(),
            StatusCode::SERVICE_UNAVAILABLE,
            "{}",
            root.display()
        );
        assert_eq!(content_type(&response), Some("application/json"));
        assert_eq!(
            json_body(response).await,
            json!({ "status": "unavailable" })
        );
    }
}

#[cfg(unix)]
#[sqlx::test]
async fn health_ready_is_503_when_the_root_is_a_symlink(pool: PgPool) {
    let real = FileRoot::new(true);
    let parent = FileRoot::new(false);
    let link = parent.0.join("link");
    std::os::unix::fs::symlink(&real.0, &link).unwrap();
    let app = app(&pool, config("test", &link));
    let response = send(&app, "GET", "/api/health/ready", &[]).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[sqlx::test]
async fn health_ready_is_503_when_the_database_is_down(pool: PgPool) {
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    pool.close().await;
    let response = send(&app, "GET", "/api/health/ready", &[]).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        json_body(response).await,
        json!({ "status": "unavailable" })
    );
}

#[sqlx::test]
async fn desktop_reviewer_follows_get_desktop_reviewer(pool: PgPool) {
    setup(&pool).await;
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    let password = browser(&pool, "me-pw").await;
    let sso = browser(&pool, "me-sso").await;
    let inactive = browser(&pool, "me-sso-inactive").await;
    let unknown = browser(&pool, "me-sso-unknown").await;
    let desktop = session(&pool, "me-sso", Duration::days(7), true).await;
    let cases: [(&[(&str, &str)], Value); 7] = [
        (&[], json!({ "status": "sign-in" })),
        (&[("cookie", &password)], json!({ "status": "sign-in" })),
        (
            &[("cookie", &sso)],
            json!({ "status": "ready", "account": "me-sub" }),
        ),
        (
            &[("cookie", &sso), ("authorization", "Bearer x")],
            json!({ "status": "sign-in" }),
        ),
        (&[("cookie", &desktop)], json!({ "status": "sign-in" })),
        (&[("cookie", &inactive)], json!({ "status": "forbidden" })),
        (&[("cookie", &unknown)], json!({ "status": "forbidden" })),
    ];
    for (headers, expected) in cases {
        let response = send(&app, "GET", "/api/desktop-reviewer", headers).await;
        assert_eq!(response.status(), StatusCode::OK, "{expected}");
        assert_eq!(
            response.headers()[header::CACHE_CONTROL],
            "private, no-store",
            "{expected}"
        );
        assert_eq!(json_body(response).await, expected);
    }
}

#[sqlx::test]
async fn get_only_paths_answer_405_to_post(pool: PgPool) {
    let root = FileRoot::new(true);
    let app = app(&pool, config("test", &root.0));
    for path in [
        "/api/me",
        "/api/runtime-config",
        "/api/health/live",
        "/api/health/ready",
        "/api/desktop-reviewer",
    ] {
        let response = send(&app, "POST", path, &[]).await;
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED, "{path}");
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert!(bytes.is_empty(), "{path}");
    }
}

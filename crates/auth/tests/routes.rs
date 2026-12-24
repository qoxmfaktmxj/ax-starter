#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `/api/auth/*` 라우터 시험. 기대값은 Next(Better Auth 1.7.7) 기준선
//! `tests/api/auth.test.ts` 기록과 Better Auth 소스에서 잰 값이다. OIDC 왕복은 IdP가 필요하므로
//! `tests/api/auth.test.ts`를 `AX_RECORD_SIDE=rust`로 돌려 확인한다.

use std::{fs, path::Path, sync::Arc};

use ax_auth::{cookie, password};
use ax_kernel::{Config, time::DbTime};
use axum::{
    Router,
    body::Body,
    extract::FromRef,
    http::{Request, StatusCode, header},
};
use http_body_util::BodyExt as _;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt as _;

const ORIGIN: &str = "http://portal:8080";
const PASSWORD: &str = "routes-test-pass-0000";
const GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

#[derive(Clone, FromRef)]
struct State {
    db: PgPool,
    config: Arc<Config>,
}

fn secret() -> String {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap();
    vectors["secret"].as_str().unwrap().to_owned()
}

fn config() -> Config {
    let secret = secret();
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "APP_ORIGIN" => Some(ORIGIN.to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(secret.clone()),
        "OIDC_ISSUER" => Some("http://oidc.invalid/default".to_owned()),
        _ => None,
    })
    .unwrap()
}

async fn migrate(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        let sql = fs::read_to_string(dir.join(file)).unwrap();
        sqlx::raw_sql(&sql).execute(pool).await.unwrap();
    }
}

/// 비밀번호 계정 하나(아이디 `pw-user`)와 OIDC 계정 둘(`sso-owner`, `sso-other`)을 만든다.
async fn setup(pool: &PgPool) {
    migrate(pool).await;
    let hash = password::hash(PASSWORD);
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email, username, display_username, created_at, updated_at)
         VALUES ('pw-user', 'pw-user', 'pw-user@password.example.invalid', 'pw-user', 'pw-user',
                 '2026-12-01 00:00:00.123', '2026-12-01 00:00:00.123'),
                ('sso-owner', 'owner', 'owner@example.invalid', NULL, NULL, now(), now()),
                ('sso-other', 'other', 'other@example.invalid', NULL, NULL, now(), now())",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO account (id, account_id, provider_id, user_id, password, updated_at)
         VALUES ('pw-cred', 'pw-user', 'credential', 'pw-user', $1, now()),
                ('owner-oidc', 'owner-sub', 'local-oidc', 'sso-owner', NULL, now()),
                ('other-oidc', 'other-sub', 'local-oidc', 'sso-other', NULL, now())",
    )
    .bind(hash)
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app_users (issuer, subject, role_code, data_scope, active)
         VALUES ('http://oidc.invalid/default', 'owner-sub', 'EMPLOYEE', 'SELF', 1),
                ('http://oidc.invalid/default', 'other-sub', 'EMPLOYEE', 'SELF', 1)",
    )
    .execute(pool)
    .await
    .unwrap();
}

fn app(pool: PgPool) -> Router {
    Router::from(ax_auth::router::<State>()).with_state(State {
        db: pool,
        config: Arc::new(config()),
    })
}

struct Res {
    status: StatusCode,
    content_type: Option<String>,
    location: Option<String>,
    cookies: Vec<String>,
    text: String,
}

impl Res {
    fn json(&self) -> Value {
        serde_json::from_str(&self.text).unwrap()
    }

    fn cookie(&self, name: &str) -> Option<&String> {
        self.cookies
            .iter()
            .find(|line| line.starts_with(&format!("{name}=")))
    }

    /// Set-Cookie에서 서명 쿠키 값(인코딩된 상태)을 꺼낸다.
    fn cookie_value(&self, name: &str) -> String {
        let line = self.cookie(name).unwrap();
        line[name.len() + 1..].split(';').next().unwrap().to_owned()
    }
}

/// `ip`는 X-Forwarded-For다. 시험마다 다른 값을 써서 레이트리밋 버킷을 나눈다.
async fn send(
    app: &Router,
    ip: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
    extra: &[(&str, &str)],
) -> Res {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("x-forwarded-for", ip);
    let has_origin = extra.iter().any(|(name, _)| *name == "origin");
    if !has_origin {
        builder = builder.header("origin", ORIGIN);
    }
    let mut content_type = body.is_some();
    for (name, value) in extra {
        if *name == "content-type" {
            content_type = false;
        }
        if !value.is_empty() {
            builder = builder.header(*name, *value);
        }
    }
    if content_type {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    let request = builder
        .body(body.map_or_else(Body::empty, |text| Body::from(text.to_owned())))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Res {
        status,
        content_type: headers
            .get(header::CONTENT_TYPE)
            .map(|v| v.to_str().unwrap().to_owned()),
        location: headers
            .get(header::LOCATION)
            .map(|v| v.to_str().unwrap().to_owned()),
        cookies: headers
            .get_all(header::SET_COOKIE)
            .iter()
            .map(|v| v.to_str().unwrap().to_owned())
            .collect(),
        text: String::from_utf8(bytes.to_vec()).unwrap(),
    }
}

async fn login(app: &Router, ip: &str) -> Res {
    let body = json!({ "username": "pw-user", "password": PASSWORD }).to_string();
    let res = send(
        app,
        ip,
        "POST",
        "/api/auth/sign-in/username",
        Some(&body),
        &[],
    )
    .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    res
}

/// 세션 행을 직접 넣고 서명 쿠키 헤더 값을 돌려준다.
async fn session_for(pool: &PgPool, user: &str, token: &str, expires_at: OffsetDateTime) -> String {
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at, ip_address, user_agent)
         VALUES ($1, $1, $2, $3, $4, $4, '', '')",
    )
    .bind(token)
    .bind(user)
    .bind(DbTime(expires_at))
    .bind(DbTime(OffsetDateTime::now_utc() - Duration::days(1)))
    .execute(pool)
    .await
    .unwrap();
    format!(
        "better-auth.session_token={}",
        cookie::sign(token, &secret())
    )
}

fn deletion() -> Vec<String> {
    [
        "better-auth.session_token",
        "better-auth.session_data",
        "better-auth.dont_remember",
    ]
    .iter()
    .map(|name| format!("{name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax"))
    .collect()
}

#[sqlx::test]
async fn unknown_paths_and_methods_are_empty_404(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool);
    for (method, path) in [
        ("GET", "/api/auth/no-such-endpoint"),
        ("GET", "/api/auth"),
        ("GET", "/api/auth/sign-in/username"),
        ("GET", "/api/auth/get-session/"),
        ("GET", "/api/auth//get-session"),
        ("HEAD", "/api/auth/get-session"),
        ("GET", "/api/auth/ok"),
    ] {
        let res = send(&app, "10.0.1.1", method, path, None, &[]).await;
        assert_eq!(res.status, StatusCode::NOT_FOUND, "{method} {path}");
        assert_eq!(res.content_type, None, "{method} {path}");
        assert_eq!(res.text, "", "{method} {path}");
    }
}

#[sqlx::test]
async fn body_parsing_and_schema_errors_match_better_call(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool);
    let ip = "10.0.2.1";
    let path = "/api/auth/sign-in/username";
    let plain = send(
        &app,
        ip,
        "POST",
        path,
        Some("{}"),
        &[("content-type", "text/plain")],
    )
    .await;
    assert_eq!(plain.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(
        plain.text,
        r#"{"message":"Content-Type \"text/plain\" is not allowed. Allowed types: application/json","code":"UNSUPPORTED_MEDIA_TYPE"}"#
    );
    let missing = send(&app, ip, "POST", path, None, &[]).await;
    assert_eq!(missing.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(
        missing.text,
        r#"{"message":"Content-Type is required. Allowed types: application/json","code":"UNSUPPORTED_MEDIA_TYPE"}"#
    );
    let empty = send(
        &app,
        ip,
        "POST",
        path,
        None,
        &[("content-type", "application/json")],
    )
    .await;
    assert_eq!(empty.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        empty.text,
        r#"{"message":"Invalid JSON in request body","code":"BAD_REQUEST"}"#
    );
    assert_eq!(empty.content_type.as_deref(), Some("application/json"));
    let array = send(&app, ip, "POST", path, Some("[1]"), &[]).await;
    assert_eq!(
        array.json(),
        json!({"message": "[body] Invalid input: expected object, received array", "code": "VALIDATION_ERROR"})
    );
    let types = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":null,"password":5,"rememberMe":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(
        types.json()["message"],
        "[body.username] Invalid input: expected string, received null; [body.password] Invalid input: expected string, received number; [body.rememberMe] Invalid input: expected boolean, received string"
    );
    let signup = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-up/email",
        Some(r#"{"email":"bad"}"#),
        &[],
    )
    .await;
    assert_eq!(
        signup.json()["message"],
        "[body.name] Invalid input: expected string, received undefined; [body.email] Invalid email address; [body.password] Invalid input: expected string, received undefined"
    );
    let grant = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(r#"{"grant_type":"x","device_code":"x","client_id":"isu-workspace"}"#),
        &[],
    )
    .await;
    assert_eq!(
        grant.json()["message"],
        "[body.grant_type] Invalid input: expected \"urn:ietf:params:oauth:grant-type:device_code\""
    );
    let code = send(&app, ip, "POST", "/api/auth/device/code", Some("{}"), &[]).await;
    assert_eq!(code.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        code.json(),
        json!({"error": "invalid_request", "error_description": "[body.client_id] Invalid input: expected string, received undefined"})
    );
}

#[sqlx::test]
async fn username_login_issues_better_auth_session(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let res = login(&app, "10.0.3.1").await;
    let session = res.cookie("better-auth.session_token").unwrap();
    assert!(
        session.ends_with("; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax"),
        "{session}"
    );
    let body = res.json();
    let token = body["token"].as_str().unwrap();
    assert!(res.text.starts_with(&format!(
        r#"{{"redirect":false,"token":"{token}","user":{{"name":"pw-user","email":"pw-user@password.example.invalid","emailVerified":false,"image":null,"createdAt":"2026-12-01T00:00:00.123Z","updatedAt":"2026-12-01T00:00:00.123Z","username":"pw-user","displayUsername":"pw-user","id":"pw-user"}}}}"#
    )), "{}", res.text);
    assert_eq!(
        cookie::verify(&res.cookie_value("better-auth.session_token"), &[secret()]).as_deref(),
        Some(token)
    );
    let (ip, left): (Option<String>, f64) = sqlx::query_as(
        "SELECT ip_address, extract(epoch from expires_at - (now() at time zone 'utc'))::float8
         FROM session WHERE token = $1",
    )
    .bind(token)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(ip.as_deref(), Some("10.0.3.1"));
    assert!(left > 7.0 * 86400.0 - 60.0, "{left}");

    let forget = send(
        &app,
        "10.0.3.1",
        "POST",
        "/api/auth/sign-in/username",
        Some(
            &json!({"username": "pw-user", "password": PASSWORD, "rememberMe": false}).to_string(),
        ),
        &[],
    )
    .await;
    assert!(
        forget
            .cookie("better-auth.session_token")
            .unwrap()
            .ends_with("; Path=/; HttpOnly; SameSite=Lax")
    );
    assert!(
        !forget
            .cookie("better-auth.session_token")
            .unwrap()
            .contains("Max-Age")
    );
    assert!(
        forget
            .cookie("better-auth.dont_remember")
            .unwrap()
            .starts_with("better-auth.dont_remember=true.")
    );
}

#[sqlx::test]
async fn username_login_rejections(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.4.1";
    let path = "/api/auth/sign-in/username";
    let wrong = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"pw-user","password":"wrong-pass-0000"}"#),
        &[],
    )
    .await;
    assert_eq!(wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        wrong.text,
        r#"{"message":"Invalid username or password","code":"INVALID_USERNAME_OR_PASSWORD"}"#
    );
    let unknown = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"nobody","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(unknown.status, StatusCode::UNAUTHORIZED);
    let upper = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"PW-user","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(upper.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        upper.text,
        r#"{"message":"Username is invalid","code":"INVALID_USERNAME"}"#
    );
    let short = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"ab","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(
        short.text,
        r#"{"message":"Username is too short","code":"USERNAME_TOO_SHORT"}"#
    );
    let empty = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(empty.status, StatusCode::UNAUTHORIZED);
    let long = "p".repeat(129);
    let too_long = send(
        &app,
        ip,
        "POST",
        path,
        Some(&json!({"username":"pw-user","password":long}).to_string()),
        &[],
    )
    .await;
    assert_eq!(
        too_long.text,
        r#"{"message":"Password too long","code":"PASSWORD_TOO_LONG"}"#
    );

    // TS verifyPassword는 `salt:key` 형식이 아니면 예외를 던지고 Better Auth 라우터는 빈 500을 준다.
    sqlx::query("UPDATE account SET password = 'not-a-hash' WHERE id = 'pw-cred'")
        .execute(&pool)
        .await
        .unwrap();
    let broken = send(
        &app,
        ip,
        "POST",
        path,
        Some(r#"{"username":"pw-user","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(broken.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(broken.content_type, None);
    assert_eq!(broken.text, "");
}

// 비밀번호가 없는 SSO 전용 계정도 없는 아이디와 같은 해시 시간을 써야 응답 시간으로 구별되지 않는다.
#[sqlx::test]
async fn username_login_hashes_for_accounts_without_a_password(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("UPDATE \"user\" SET username = 'sso-owner' WHERE id = 'sso-owner'")
        .execute(&pool)
        .await
        .unwrap();
    let app = app(pool);
    // 함께 도는 시험의 부하를 걸러 내려고 세 번 잰 값의 최솟값을 비교한다.
    let mut fastest = [std::time::Duration::MAX; 2];
    for (index, username) in ["no-such-user", "sso-owner"].repeat(3).iter().enumerate() {
        let body = json!({ "username": username, "password": PASSWORD }).to_string();
        let started = std::time::Instant::now();
        let res = send(
            &app,
            "10.9.0.1",
            "POST",
            "/api/auth/sign-in/username",
            Some(&body),
            &[],
        )
        .await;
        fastest[index % 2] = fastest[index % 2].min(started.elapsed());
        assert_eq!(res.status, StatusCode::UNAUTHORIZED);
        assert_eq!(res.json()["code"], "INVALID_USERNAME_OR_PASSWORD");
    }
    assert!(fastest[1] * 3 > fastest[0], "{fastest:?}");
}

#[sqlx::test]
async fn email_login_and_signup_rejection(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.5.1";
    let ok = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-in/email",
        Some(
            &json!({"email": "PW-USER@password.example.invalid", "password": PASSWORD}).to_string(),
        ),
        &[],
    )
    .await;
    assert_eq!(ok.status, StatusCode::OK, "{}", ok.text);
    assert_eq!(ok.json()["user"]["id"], "pw-user");
    let ip = "10.0.5.2";
    let bad = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-in/email",
        Some(r#"{"email":"nope","password":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(
        bad.text,
        r#"{"message":"Invalid email","code":"INVALID_EMAIL"}"#
    );
    let wrong = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-in/email",
        Some(r#"{"email":"pw-user@password.example.invalid","password":"wrong-pass-0000"}"#),
        &[],
    )
    .await;
    assert_eq!(
        wrong.text,
        r#"{"message":"Invalid email or password","code":"INVALID_EMAIL_OR_PASSWORD"}"#
    );

    let ip = "10.0.5.3";
    let signup = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-up/email",
        Some(r#"{"email":"new@example.invalid","password":"pass-0000","name":"n","username":"new-user"}"#),
        &[],
    )
    .await;
    assert_eq!(signup.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        signup.text,
        r#"{"message":"Email and password sign up is not enabled","code":"EMAIL_PASSWORD_SIGN_UP_DISABLED"}"#
    );
    let taken = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-up/email",
        Some(r#"{"email":"new@example.invalid","password":"pass-0000","name":"n","username":"PW-user"}"#),
        &[],
    )
    .await;
    assert_eq!(
        taken.text,
        r#"{"message":"Username is invalid","code":"INVALID_USERNAME"}"#
    );
    let ip = "10.0.5.4";
    let taken = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-up/email",
        Some(r#"{"email":"new@example.invalid","password":"pass-0000","name":"n","username":"pw-user"}"#),
        &[],
    )
    .await;
    assert_eq!(taken.status, signup.status);
    assert_eq!(taken.text, signup.text);
    let users: i64 =
        sqlx::query_scalar("SELECT count(*) FROM \"user\" WHERE email = 'new@example.invalid'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(users, 0);
}

#[sqlx::test]
async fn get_session_shapes_cleanup_and_refresh(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.6.1";
    let anonymous = send(&app, ip, "GET", "/api/auth/get-session", None, &[]).await;
    assert_eq!(anonymous.status, StatusCode::OK);
    assert_eq!(anonymous.text, "null");
    assert_eq!(anonymous.content_type.as_deref(), Some("application/json"));

    let fresh = OffsetDateTime::now_utc() + Duration::days(7);
    let cookie = session_for(&pool, "pw-user", "tok-fresh", fresh).await;
    let with_data = format!(
        "{cookie}; better-auth.session_data=stale; better-auth.session_data.0=x; better-auth.session_data.x=y"
    );
    let res = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", &with_data)],
    )
    .await;
    assert_eq!(res.status, StatusCode::OK);
    assert_eq!(
        res.cookies,
        vec![
            "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data.0=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
        ]
    );
    let body = res.json();
    let keys: Vec<&String> = body["session"].as_object().unwrap().keys().collect();
    assert_eq!(keys.len(), 8);
    assert!(
        res.text.starts_with(r#"{"session":{"expiresAt":""#),
        "{}",
        res.text
    );
    assert!(
        res.text.contains(r#","token":"tok-fresh","createdAt":""#),
        "{}",
        res.text
    );
    assert!(res.text.contains(r#","ipAddress":"","userAgent":"","userId":"pw-user","id":"tok-fresh"},"user":{"name":"pw-user""#), "{}", res.text);

    // 갱신 대상: 만료가 6일 미만 남았다.
    let due = OffsetDateTime::now_utc() + Duration::days(6) - Duration::minutes(1);
    let cookie = session_for(&pool, "pw-user", "tok-due", due).await;
    let skipped = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session?disableRefresh=true",
        None,
        &[("cookie", &cookie)],
    )
    .await;
    assert!(skipped.cookies.is_empty());
    let refreshed = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(refreshed.cookies.len(), 1);
    assert!(refreshed.cookies[0].ends_with("; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax"));
    let left: f64 = sqlx::query_scalar(
        "SELECT extract(epoch from expires_at - (now() at time zone 'utc'))::float8 FROM session WHERE token = 'tok-due'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(left > 7.0 * 86400.0 - 60.0, "{left}");

    // 만료: 삭제 쿠키 3개(남은 session_data 청크 포함), null, 행 삭제.
    let expired = session_for(
        &pool,
        "pw-user",
        "tok-old",
        OffsetDateTime::now_utc() - Duration::minutes(1),
    )
    .await;
    let gone = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", &expired)],
    )
    .await;
    assert_eq!(gone.text, "null");
    assert_eq!(gone.cookies, deletion());
    let with_data = format!("{expired}; better-auth.session_data.0=x");
    let gone = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", &with_data)],
    )
    .await;
    assert_eq!(
        gone.cookies,
        vec![
            "better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.session_data.0=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
            "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
        ]
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM session WHERE token = 'tok-old'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    let post = send(&app, ip, "POST", "/api/auth/get-session", Some("{}"), &[]).await;
    assert_eq!(post.status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(
        post.json()["code"],
        "METHOD_NOT_ALLOWED_DEFER_SESSION_REQUIRED"
    );

    let bearer = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", &cookie), ("authorization", "Bearer nope")],
    )
    .await;
    assert_eq!(bearer.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        bearer.text,
        r#"{"message":"유효한 데스크톱 세션이 필요합니다."}"#
    );
}

#[sqlx::test]
async fn sign_out_does_not_report_success_when_delete_fails(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let cookie = session_for(
        &pool,
        "pw-user",
        "tok-out-failure",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    sqlx::raw_sql(
        "CREATE FUNCTION reject_logout() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN RAISE EXCEPTION 'session delete failed'; END $$;
         CREATE TRIGGER reject_logout BEFORE DELETE ON session
           FOR EACH ROW EXECUTE FUNCTION reject_logout();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let res = send(
        &app,
        "10.0.7.2",
        "POST",
        "/api/auth/sign-out",
        Some("{}"),
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(res.status, StatusCode::INTERNAL_SERVER_ERROR);
    assert!(res.cookies.is_empty());
    assert!(res.text.is_empty());
    let rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM session WHERE token = 'tok-out-failure'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(rows, 1);
}

#[sqlx::test]
async fn sign_out_and_origin_checks(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.7.1";
    let cookie = session_for(
        &pool,
        "pw-user",
        "tok-out",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    let evil = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-out",
        Some("{}"),
        &[("cookie", &cookie), ("origin", "http://evil.example")],
    )
    .await;
    assert_eq!(evil.status, StatusCode::FORBIDDEN);
    assert_eq!(
        evil.text,
        r#"{"message":"Invalid origin","code":"INVALID_ORIGIN"}"#
    );
    let none = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-out",
        Some("{}"),
        &[("cookie", &cookie), ("origin", "")],
    )
    .await;
    assert_eq!(
        none.text,
        r#"{"message":"Missing or null Origin","code":"MISSING_OR_NULL_ORIGIN"}"#
    );
    let referer = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-out",
        Some("{}"),
        &[
            ("cookie", &cookie),
            ("origin", ""),
            ("referer", "http://portal:8080/login"),
        ],
    )
    .await;
    assert_eq!(referer.status, StatusCode::OK);
    assert_eq!(referer.text, r#"{"success":true}"#);
    assert_eq!(referer.cookies, deletion());
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM session WHERE token = 'tok-out'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);

    let social = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-in/social",
        Some(r#"{"provider":"local-oidc","callbackURL":"https://evil.example/"}"#),
        &[],
    )
    .await;
    assert_eq!(
        social.text,
        r#"{"message":"Invalid callbackURL","code":"INVALID_CALLBACK_URL"}"#
    );
    let error = send(
        &app,
        ip,
        "POST",
        "/api/auth/sign-in/social",
        Some(r#"{"provider":"local-oidc","callbackURL":"/","errorCallbackURL":"//evil.example"}"#),
        &[],
    )
    .await;
    assert_eq!(
        error.text,
        r#"{"message":"Invalid errorCallbackURL","code":"INVALID_ERROR_CALLBACK_URL"}"#
    );
}

#[sqlx::test]
async fn callback_without_valid_state_redirects_to_error_page(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool);
    let ip = "10.0.8.1";
    let nostate = send(
        &app,
        ip,
        "GET",
        "/api/auth/callback/local-oidc?code=abc",
        None,
        &[],
    )
    .await;
    assert_eq!(nostate.status, StatusCode::FOUND);
    assert_eq!(nostate.content_type.as_deref(), Some("application/json"));
    assert_eq!(nostate.text, "");
    assert_eq!(
        nostate.location.as_deref(),
        Some("http://portal:8080/api/auth/error?error=state_not_found")
    );
    let unknown = send(
        &app,
        ip,
        "GET",
        "/api/auth/callback/local-oidc?code=abc&state=zzz",
        None,
        &[],
    )
    .await;
    assert_eq!(
        unknown.location.as_deref(),
        Some("http://portal:8080/api/auth/error?error=state_mismatch")
    );
    let post = send(
        &app,
        ip,
        "POST",
        "/api/auth/callback/local-oidc?code=abc&state=zzz",
        Some("{}"),
        &[],
    )
    .await;
    assert_eq!(post.status, StatusCode::FOUND);
    assert_eq!(
        post.location.as_deref(),
        Some("http://portal:8080/api/auth/callback/local-oidc?code=abc&state=zzz")
    );
}

async fn device_code(app: &Router, ip: &str) -> (String, String) {
    let res = send(
        app,
        ip,
        "POST",
        "/api/auth/device/code",
        Some(r#"{"client_id":"isu-workspace"}"#),
        &[],
    )
    .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    let body = res.json();
    let user_code = body["user_code"].as_str().unwrap().to_owned();
    assert_eq!(
        res.text,
        format!(
            r#"{{"device_code":"{}","user_code":"{user_code}","verification_uri":"http://portal:8080/desktop-link","verification_uri_complete":"http://portal:8080/desktop-link?user_code={user_code}","expires_in":300,"interval":5}}"#,
            body["device_code"].as_str().unwrap()
        )
    );
    (body["device_code"].as_str().unwrap().to_owned(), user_code)
}

fn token_body(code: &str) -> String {
    json!({"grant_type": GRANT, "device_code": code, "client_id": "isu-workspace"}).to_string()
}

#[sqlx::test]
async fn device_flow_follows_project_hooks(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.9.1";
    let review = ("x-ax-desktop-review", "1");
    let (code, user_code) = device_code(&app, ip).await;
    assert!(code.len() == 40 && code.chars().all(|c| c.is_ascii_alphanumeric()));
    assert!(
        user_code.len() == 8
            && user_code
                .chars()
                .all(|c| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(c))
    );

    let bound = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/code",
        Some(r#"{"client_id":"isu-workspace","user_id":"x"}"#),
        &[],
    )
    .await;
    assert_eq!(
        bound.text,
        r#"{"message":"지원하지 않는 기기 연결 요청입니다."}"#
    );
    let client = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/code",
        Some(r#"{"client_id":"other"}"#),
        &[],
    )
    .await;
    assert_eq!(
        client.text,
        r#"{"error":"invalid_client","error_description":"Invalid client ID"}"#
    );

    let query = format!("/api/auth/device?user_code={user_code}");
    let owner = session_for(
        &pool,
        "sso-owner",
        "tok-owner",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    let other = session_for(
        &pool,
        "sso-other",
        "tok-other",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    let pw = session_for(
        &pool,
        "pw-user",
        "tok-pw",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    let no_header = send(&app, ip, "GET", &query, None, &[("cookie", &owner)]).await;
    assert_eq!(no_header.status, StatusCode::FORBIDDEN);
    assert_eq!(
        no_header.text,
        r#"{"message":"브라우저 기기 연결 화면에서 확인하세요."}"#
    );
    let claimed = send(&app, ip, "GET", &query, None, &[("cookie", &owner), review]).await;
    assert_eq!(
        claimed.text,
        format!(
            r#"{{"user_code":"{user_code}","status":"pending","client_id":"isu-workspace","scope":null}}"#
        )
    );
    let viewed = send(&app, ip, "GET", &query, None, &[("cookie", &other), review]).await;
    assert_eq!(
        viewed.text,
        format!(r#"{{"user_code":"{user_code}","status":"pending"}}"#)
    );
    let approve = json!({"userCode": user_code}).to_string();
    let stolen = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&approve),
        &[("cookie", &other), review],
    )
    .await;
    assert_eq!(stolen.status, StatusCode::FORBIDDEN);
    assert_eq!(
        stolen.text,
        r#"{"error":"access_denied","error_description":"You are not authorized to approve this device authorization"}"#
    );
    let password = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&approve),
        &[("cookie", &pw), review],
    )
    .await;
    assert_eq!(password.status, StatusCode::UNAUTHORIZED);
    assert_eq!(
        password.text,
        r#"{"message":"활성 SSO 업무 계정이 필요합니다."}"#
    );
    let cross = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&approve),
        &[
            ("cookie", &owner),
            review,
            ("origin", "http://evil.example"),
        ],
    )
    .await;
    assert_eq!(cross.status, StatusCode::FORBIDDEN);
    sqlx::query("UPDATE app_users SET active = 0 WHERE subject = 'other-sub'")
        .execute(&pool)
        .await
        .unwrap();
    let inactive = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&approve),
        &[("cookie", &other), review],
    )
    .await;
    assert_eq!(inactive.status, StatusCode::FORBIDDEN);
    assert_eq!(
        inactive.text,
        r#"{"message":"활성 SSO 업무 계정이 필요합니다."}"#
    );

    let pending = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(
        pending.text,
        r#"{"error":"authorization_pending","error_description":"Authorization pending"}"#
    );
    let slow = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(
        slow.text,
        r#"{"error":"slow_down","error_description":"Polling too frequently"}"#
    );
    let ok = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&approve),
        &[("cookie", &owner), review],
    )
    .await;
    assert_eq!(ok.text, r#"{"success":true}"#);
    sqlx::query("UPDATE device_code SET last_polled_at = NULL")
        .execute(&pool)
        .await
        .unwrap();
    let issued = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(issued.status, StatusCode::OK, "{}", issued.text);
    let body = issued.json();
    assert_eq!(body["token_type"], "Bearer");
    assert_eq!(body["scope"], "");
    let expires_in = body["expires_in"].as_i64().unwrap();
    assert!((604_799..=604_800).contains(&expires_in));
    let access = body["access_token"].as_str().unwrap().to_owned();
    let desktop: bool =
        sqlx::query_scalar("SELECT desktop_authorized FROM session WHERE token = $1")
            .bind(&access)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(desktop);
    let again = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(
        again.text,
        r#"{"error":"invalid_grant","error_description":"Invalid device code"}"#
    );
    let bearer = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("authorization", &format!("Bearer {access}"))],
    )
    .await;
    assert_eq!(bearer.json()["session"]["userId"], "sso-owner");
    assert!(bearer.json()["session"].get("token").is_none());
}

#[sqlx::test]
async fn only_one_device_decision_succeeds(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.10.2";
    let owner = session_for(
        &pool,
        "sso-owner",
        "tok-owner",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;
    let headers = [("cookie", owner.as_str()), ("x-ax-desktop-review", "1")];
    let (_, user_code) = device_code(&app, ip).await;
    let claim = send(
        &app,
        ip,
        "GET",
        &format!("/api/auth/device?user_code={user_code}"),
        None,
        &headers,
    )
    .await;
    assert_eq!(claim.status, StatusCode::OK);
    let body = json!({"userCode": user_code}).to_string();
    let (approve, deny) = tokio::join!(
        send(
            &app,
            ip,
            "POST",
            "/api/auth/device/approve",
            Some(&body),
            &headers
        ),
        send(
            &app,
            ip,
            "POST",
            "/api/auth/device/deny",
            Some(&body),
            &headers
        ),
    );
    let (winner, loser, expected) = if approve.status == StatusCode::OK {
        (approve, deny, "approved")
    } else {
        (deny, approve, "denied")
    };
    assert_eq!(winner.status, StatusCode::OK);
    assert_eq!(loser.status, StatusCode::BAD_REQUEST);
    assert_eq!(
        loser.json()["error_description"],
        "Device code already processed"
    );
    let status: String = sqlx::query_scalar("SELECT status FROM device_code WHERE user_code = $1")
        .bind(user_code)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(status, expected);
}

#[sqlx::test]
async fn device_deny_expiry_and_cookie_exchange(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool.clone());
    let ip = "10.0.10.1";
    let review = ("x-ax-desktop-review", "1");
    let owner = session_for(
        &pool,
        "sso-owner",
        "tok-owner",
        OffsetDateTime::now_utc() + Duration::days(7),
    )
    .await;

    let (code, user_code) = device_code(&app, ip).await;
    send(
        &app,
        ip,
        "GET",
        &format!("/api/auth/device?user_code={user_code}"),
        None,
        &[("cookie", &owner), review],
    )
    .await;
    let deny = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/deny",
        Some(&json!({"userCode": user_code}).to_string()),
        &[("cookie", &owner), review],
    )
    .await;
    assert_eq!(deny.text, r#"{"success":true}"#);
    let denied = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(
        denied.text,
        r#"{"error":"access_denied","error_description":"Access denied"}"#
    );

    let (code, _) = device_code(&app, ip).await;
    sqlx::query("UPDATE device_code SET expires_at = expires_at - interval '10 minutes' WHERE device_code = $1")
        .bind(&code)
        .execute(&pool)
        .await
        .unwrap();
    let expired = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[],
    )
    .await;
    assert_eq!(
        expired.text,
        r#"{"error":"expired_token","error_description":"Device code has expired"}"#
    );

    let (code, user_code) = device_code(&app, ip).await;
    send(
        &app,
        ip,
        "GET",
        &format!("/api/auth/device?user_code={}", user_code.to_lowercase()),
        None,
        &[("cookie", &owner), review],
    )
    .await;
    send(
        &app,
        ip,
        "POST",
        "/api/auth/device/approve",
        Some(&json!({"userCode": user_code}).to_string()),
        &[("cookie", &owner), review],
    )
    .await;
    let exchanged = send(
        &app,
        ip,
        "POST",
        "/api/auth/device/token",
        Some(&token_body(&code)),
        &[("x-ax-device-cookie", "1")],
    )
    .await;
    assert_eq!(exchanged.status, StatusCode::OK);
    assert_eq!(exchanged.text, r#"{"authorized":true}"#);
    let cookie = exchanged.cookie("better-auth.session_token").unwrap();
    assert!(cookie.ends_with("; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax"));
    let session = send(
        &app,
        ip,
        "GET",
        "/api/auth/get-session",
        None,
        &[("cookie", cookie.split(';').next().unwrap())],
    )
    .await;
    assert_eq!(session.json()["session"]["userId"], "sso-owner");
    assert!(session.json()["session"].get("token").is_none());
    let token = cookie::verify(
        &exchanged.cookie_value("better-auth.session_token"),
        &[secret()],
    )
    .unwrap();
    let desktop: bool =
        sqlx::query_scalar("SELECT desktop_authorized FROM session WHERE token = $1")
            .bind(&token)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(desktop);
}

/// Next(production, `onAPIError` 없음)에서 잰 값: 302, Location `/?error=..`, 본문과 Content-Type 없음.
#[sqlx::test]
async fn error_endpoint_redirects_home_like_production_better_auth(pool: PgPool) {
    setup(&pool).await;
    let app = app(pool);
    for (query, location) in [
        ("?error=state_mismatch", "/?error=state_mismatch"),
        (
            "?error=please_restart_the_process&error_description=a%20b%3C",
            "/?error=please_restart_the_process&error_description=a+b%3C",
        ),
        ("?error=%3Cx%3E", "/?error=UNKNOWN"),
        ("", "/?error=UNKNOWN"),
        ("?error=a&error=b", "/?error=a"),
        ("?error_description=", "/?error=UNKNOWN"),
    ] {
        let path = format!("/api/auth/error{query}");
        let res = send(&app, "10.0.20.1", "GET", &path, None, &[]).await;
        assert_eq!(res.status, StatusCode::FOUND, "{query}");
        assert_eq!(res.location.as_deref(), Some(location), "{query}");
        assert_eq!(res.content_type, None, "{query}");
        assert_eq!(res.text, "", "{query}");
    }
    let res = send(&app, "10.0.20.2", "POST", "/api/auth/error", None, &[]).await;
    assert_eq!(res.status, StatusCode::NOT_FOUND);
}

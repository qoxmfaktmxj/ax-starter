#![allow(clippy::unwrap_used, clippy::expect_used, clippy::disallowed_methods)]

//! Better Auth 1.7.7 세션 수명 호환 시험(`api/routes/session.mjs`, `db/internal-adapter.mjs`,
//! `cookies/index.mjs`, bearer 플러그인과 프로젝트 `hooks.before`).

use std::{fs, net::IpAddr, path::Path};

use ax_auth::{
    cookie::{self, SetCookie},
    session::{self, RefreshMode, Resolved},
};
use ax_kernel::{ApiProblem, Config, time::DbTime};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use serde_json::Value;
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};

/// 시험 전용 secret. scripts/auth-vectors.mjs가 만든 값이며 실제 환경에서 쓰지 않는다.
fn secret() -> String {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap();
    vectors["secret"].as_str().unwrap().to_owned()
}

/// fixture에 담긴 Next 실제 Set-Cookie(`kind`별).
fn captured(kind: &str) -> String {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap();
    vectors["cookies"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["kind"] == kind)
        .unwrap()["setCookie"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn config() -> Config {
    let secret = secret();
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(secret.clone()),
        _ => None,
    })
    .unwrap()
}

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용한다.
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

fn now() -> OffsetDateTime {
    OffsetDateTime::now_utc()
}

async fn setup(pool: &PgPool) {
    migrate(pool).await;
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email) VALUES ('u1', 'tester', 'u1@example.invalid')",
    )
    .execute(pool)
    .await
    .unwrap();
}

async fn insert_session(pool: &PgPool, token: &str, expires_at: OffsetDateTime, desktop: bool) {
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, updated_at, desktop_authorized) \
         VALUES ($1, $1, 'u1', $2, $3, $4)",
    )
    .bind(token)
    .bind(DbTime(expires_at))
    .bind(DbTime(now() - Duration::days(1)))
    .bind(desktop)
    .execute(pool)
    .await
    .unwrap();
}

async fn stored(pool: &PgPool, token: &str) -> Option<(DbTime, DbTime)> {
    sqlx::query_as("SELECT expires_at, updated_at FROM session WHERE token = $1")
        .bind(token)
        .fetch_optional(pool)
        .await
        .unwrap()
}

fn with_cookie(pairs: &[(&str, String)]) -> HeaderMap {
    let mut headers = HeaderMap::new();
    let value = pairs
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ");
    headers.insert(header::COOKIE, HeaderValue::from_str(&value).unwrap());
    headers
}

fn session_cookie(token: &str) -> (&'static str, String) {
    ("better-auth.session_token", cookie::sign(token, &secret()))
}

fn dont_remember_cookie() -> (&'static str, String) {
    ("better-auth.dont_remember", cookie::sign("true", &secret()))
}

fn lines(cookies: &[SetCookie]) -> Vec<String> {
    cookies.iter().map(ToString::to_string).collect()
}

fn get_session() -> RefreshMode {
    RefreshMode::GetSession {
        disable_refresh: false,
    }
}

async fn resolve(pool: &PgPool, headers: &HeaderMap, mode: RefreshMode) -> Resolved {
    match session::resolve(pool, headers, &config(), mode).await {
        Ok(resolved) => resolved,
        Err(problem) => panic!("unexpected {}: {}", problem.status, problem.message),
    }
}

async fn rejected(pool: &PgPool, headers: &HeaderMap, mode: RefreshMode) -> ApiProblem {
    match session::resolve(pool, headers, &config(), mode).await {
        Ok(_) => panic!("expected 401"),
        Err(problem) => problem,
    }
}

fn close(actual: DbTime, expected: OffsetDateTime) {
    let gap = (actual.0 - expected).abs();
    assert!(gap < Duration::seconds(5), "{} vs {expected}", actual.0);
}

const DELETE_COOKIES: [&str; 3] = [
    "better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    "better-auth.session_data=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
    "better-auth.dont_remember=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax",
];

#[sqlx::test]
async fn expired_session_is_deleted_with_delete_cookies(pool: PgPool) {
    setup(&pool).await;
    insert_session(&pool, "expired-get", now() - Duration::minutes(1), false).await;
    let headers = with_cookie(&[session_cookie("expired-get")]);
    let resolved = resolve(&pool, &headers, get_session()).await;
    assert!(resolved.session.is_none());
    assert_eq!(lines(&resolved.set_cookies), DELETE_COOKIES);
    assert!(stored(&pool, "expired-get").await.is_none());

    insert_session(&pool, "expired-int", now() - Duration::minutes(1), false).await;
    let headers = with_cookie(&[session_cookie("expired-int")]);
    let resolved = resolve(&pool, &headers, RefreshMode::Internal).await;
    assert!(resolved.session.is_none());
    assert!(resolved.set_cookies.is_empty());
    assert!(stored(&pool, "expired-int").await.is_none());
}

#[sqlx::test]
async fn unknown_token_with_valid_signature_gets_delete_cookies(pool: PgPool) {
    setup(&pool).await;
    let headers = with_cookie(&[session_cookie("missing")]);
    let resolved = resolve(&pool, &headers, get_session()).await;
    assert!(resolved.session.is_none());
    assert_eq!(lines(&resolved.set_cookies), DELETE_COOKIES);
}

#[sqlx::test]
async fn bad_signature_or_no_cookie_is_anonymous_without_cookies(pool: PgPool) {
    setup(&pool).await;
    insert_session(&pool, "live", now() + Duration::days(7), false).await;
    let forged = format!("live.{}", "A".repeat(43) + "=");
    for headers in [
        HeaderMap::new(),
        with_cookie(&[("better-auth.session_token", forged)]),
    ] {
        let resolved = resolve(&pool, &headers, get_session()).await;
        assert!(resolved.session.is_none());
        assert!(resolved.set_cookies.is_empty());
    }
}

#[sqlx::test]
async fn fresh_session_is_returned_without_refresh(pool: PgPool) {
    setup(&pool).await;
    let expires = now() + Duration::days(7) - Duration::hours(1);
    insert_session(&pool, "fresh", expires, false).await;
    let before = stored(&pool, "fresh").await.unwrap();
    // better-call parseCookies: 앞뒤 공백 제거, 큰따옴표 제거, 같은 이름은 처음 값.
    let (name, value) = session_cookie("fresh");
    let raw = format!(" {name} = \"{value}\" ; {name}=ignored");
    let mut headers = HeaderMap::new();
    headers.insert(header::COOKIE, HeaderValue::from_str(&raw).unwrap());
    let resolved = resolve(&pool, &headers, get_session()).await;
    let row = resolved.session.unwrap();
    assert_eq!(row.token, "fresh");
    assert_eq!(row.user_id, "u1");
    assert!(resolved.set_cookies.is_empty());
    assert_eq!(stored(&pool, "fresh").await.unwrap(), before);
}

#[sqlx::test]
async fn due_session_is_extended_with_cookie_only_for_get_session(pool: PgPool) {
    setup(&pool).await;
    // expires_at - 7일 + 1일 <= now
    let due = now() + Duration::days(6) - Duration::minutes(1);
    insert_session(&pool, "due-get", due, false).await;
    let headers = with_cookie(&[session_cookie("due-get")]);
    let resolved = resolve(&pool, &headers, get_session()).await;
    let row = resolved.session.unwrap();
    close(row.expires_at, now() + Duration::days(7));
    close(row.updated_at, now());
    let (expires_at, updated_at) = stored(&pool, "due-get").await.unwrap();
    assert_eq!(expires_at, row.expires_at);
    assert_eq!(updated_at, row.updated_at);
    assert_eq!(
        lines(&resolved.set_cookies),
        [format!(
            "better-auth.session_token={}; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax",
            cookie::sign("due-get", &secret())
        )]
    );

    insert_session(&pool, "due-int", due, false).await;
    let headers = with_cookie(&[session_cookie("due-int")]);
    let resolved = resolve(&pool, &headers, RefreshMode::Internal).await;
    assert!(resolved.set_cookies.is_empty());
    let (expires_at, _) = stored(&pool, "due-int").await.unwrap();
    close(expires_at, now() + Duration::days(7));
}

#[sqlx::test]
async fn dont_remember_or_disable_refresh_skips_refresh(pool: PgPool) {
    setup(&pool).await;
    let due = now() + Duration::days(1) - Duration::minutes(1);
    insert_session(&pool, "due", due, false).await;
    let before = stored(&pool, "due").await.unwrap();
    let cases = [
        (
            with_cookie(&[session_cookie("due"), dont_remember_cookie()]),
            get_session(),
        ),
        (
            with_cookie(&[session_cookie("due"), dont_remember_cookie()]),
            RefreshMode::Internal,
        ),
        (
            with_cookie(&[session_cookie("due")]),
            RefreshMode::GetSession {
                disable_refresh: true,
            },
        ),
    ];
    for (headers, mode) in cases {
        let resolved = resolve(&pool, &headers, mode).await;
        assert_eq!(resolved.session.unwrap().token, "due");
        assert!(resolved.set_cookies.is_empty());
        assert_eq!(stored(&pool, "due").await.unwrap(), before);
    }
}

#[sqlx::test]
async fn create_without_remember_me_expires_in_one_day_without_max_age(pool: PgPool) {
    setup(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    let ip: IpAddr = "203.0.113.7".parse().unwrap();
    let (row, cookies) = session::create(
        &mut tx,
        &config(),
        "u1",
        false,
        false,
        Some(ip),
        Some("test-agent"),
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    assert_eq!(row.token.len(), 32);
    assert_eq!(row.id.len(), 32);
    assert!(row.token.bytes().all(|b| b.is_ascii_alphanumeric()));
    close(row.expires_at, now() + Duration::days(1));
    assert_eq!(row.created_at, row.updated_at);
    assert_eq!(row.ip_address.as_deref(), Some("203.0.113.7"));
    assert_eq!(row.user_agent.as_deref(), Some("test-agent"));
    assert!(!row.desktop_authorized);
    let (expires_at, updated_at) = stored(&pool, &row.token).await.unwrap();
    assert_eq!((expires_at, updated_at), (row.expires_at, row.updated_at));

    let lines = lines(&cookies);
    assert_eq!(
        lines[0],
        format!(
            "better-auth.session_token={}; Path=/; HttpOnly; SameSite=Lax",
            cookie::sign(&row.token, &secret())
        )
    );
    // Next가 실제로 보낸 dont_remember 쿠키와 바이트 단위로 같다.
    assert_eq!(lines[1], captured("dont-remember"));
    assert_eq!(lines.len(), 2);
}

#[sqlx::test]
async fn create_with_remember_me_lasts_seven_days(pool: PgPool) {
    setup(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    let (row, cookies) = session::create(&mut tx, &config(), "u1", true, true, None, None)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    close(row.expires_at, now() + Duration::days(7));
    assert!(row.desktop_authorized);
    assert_eq!(row.ip_address.as_deref(), Some(""));
    assert_eq!(row.user_agent.as_deref(), Some(""));
    assert_eq!(
        lines(&cookies),
        [format!(
            "better-auth.session_token={}; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax",
            cookie::sign(&row.token, &secret())
        )]
    );
}

#[sqlx::test]
async fn ipv6_session_address_is_stored_like_better_auth(pool: PgPool) {
    setup(&pool).await;
    let mut headers = HeaderMap::new();
    headers.insert(
        "x-forwarded-for",
        HeaderValue::from_static("2001:DB8:1:2:3:4:5:6"),
    );
    let ip = ax_auth::ip::client_ip(&headers);
    let mut tx = pool.begin().await.unwrap();
    let (row, _) = session::create(&mut tx, &config(), "u1", true, false, ip, None)
        .await
        .unwrap();
    assert_eq!(
        row.ip_address.as_deref(),
        Some("2001:0db8:0001:0002:0000:0000:0000:0000")
    );
}

#[test]
fn set_cookie_serialization_matches_captured_next_cookies() {
    let attrs = |max_age| cookie::Attrs {
        max_age,
        http_only: true,
        same_site_lax: true,
        path: "/",
        secure: false,
    };
    let vectors: Value = serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap();
    for c in vectors["cookies"].as_array().unwrap() {
        let max_age = c["attributes"]
            .as_array()
            .unwrap()
            .iter()
            .find_map(|a| a.as_str().unwrap().strip_prefix("Max-Age="))
            .map(|n| n.parse().unwrap());
        let line = SetCookie {
            name: c["name"].as_str().unwrap().to_owned(),
            value: c["rawValue"].as_str().unwrap().to_owned(),
            attrs: attrs(max_age),
        };
        assert_eq!(line.to_string(), c["setCookie"].as_str().unwrap());
    }
    // `__Secure-` 이름은 better-call `_serialize`처럼 Secure를 붙인다(HttpOnly 뒤, SameSite 앞).
    let secure = SetCookie {
        name: "__Secure-better-auth.session_token".to_owned(),
        value: "v".to_owned(),
        attrs: attrs(Some(0)),
    };
    assert_eq!(
        secure.to_string(),
        "__Secure-better-auth.session_token=v; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax"
    );
}

#[sqlx::test]
async fn bearer_requires_unexpired_desktop_session(pool: PgPool) {
    setup(&pool).await;
    insert_session(&pool, "web", now() + Duration::days(7), false).await;
    insert_session(&pool, "desk", now() + Duration::days(7), true).await;
    insert_session(&pool, "desk-old", now() - Duration::minutes(1), true).await;
    let bearer = |token: &str, cookie: Option<&str>| {
        let mut headers = match cookie {
            Some(token) => with_cookie(&[session_cookie(token)]),
            None => HeaderMap::new(),
        };
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
        );
        headers
    };
    for mode in [get_session(), RefreshMode::Internal] {
        for headers in [
            bearer("web", None),
            bearer("desk-old", None),
            bearer("nope", Some("web")),
            bearer("", Some("web")),
        ] {
            let mode = match mode {
                RefreshMode::Internal => RefreshMode::Internal,
                RefreshMode::GetSession { .. } => get_session(),
            };
            let problem = rejected(&pool, &headers, mode).await;
            assert_eq!(problem.status, StatusCode::UNAUTHORIZED);
        }
    }
    // 업무 API 경로는 TS resolveRequestContext와 같은 401 본문을 쓴다.
    let problem = rejected(&pool, &bearer("web", None), RefreshMode::Internal).await;
    assert_eq!(problem.code, "UNAUTHENTICATED");
    // 유효한 Bearer는 쿠키보다 우선한다. 접두사는 대소문자를 가리지 않는다.
    let mut headers = bearer("desk", Some("web"));
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("bEaReR   desk  "),
    );
    let resolved = resolve(&pool, &headers, get_session()).await;
    assert_eq!(resolved.session.unwrap().token, "desk");
    // Bearer가 아닌 Authorization은 무시한다.
    let mut headers = with_cookie(&[session_cookie("web")]);
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_static("Basic d2ViOg=="),
    );
    let resolved = resolve(&pool, &headers, get_session()).await;
    assert_eq!(resolved.session.unwrap().token, "web");
}

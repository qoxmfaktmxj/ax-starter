#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `GET /api/chat/live` 업그레이드 거절 규칙(CSWSH 방어). TS `apps/worker/chat-gateway.ts:139-150`:
//! Origin이 `APP_ORIGIN`과 정확히 같고 경로와 쿼리가 정확히 `/api/chat/live`여야 한다(아니면 403).
//! 실제 TCP 서버와 tungstenite 클라이언트로 확인한다.

mod chat_support;

use std::{sync::Arc, time::Duration};

use ax_auth::cookie;
use ax_groupware::chat::{self, Hub};
use ax_kernel::Config;
use axum::Router;
use futures_util::StreamExt as _;
use sqlx::PgPool;
use tokio_tungstenite::tungstenite::{
    self, Message, client::IntoClientRequest as _, http::HeaderValue,
};
use uuid::Uuid;

const SECRET: &str = "groupware-chat-live-secret-0123456789abcdef";
const ORIGIN: &str = "http://portal:8080";

fn config() -> Config {
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "APP_ORIGIN" => Some(ORIGIN.to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(SECRET.to_owned()),
        "OIDC_CLIENT_SECRET" => Some("unused".to_owned()),
        "OIDC_ISSUER" => Some("http://oidc.invalid/default".to_owned()),
        _ => None,
    })
    .unwrap()
}

/// 채팅 역할 계정 하나와 서명한 세션 쿠키. 돌려주는 값은 (직원 id, 쿠키).
async fn account(pool: &PgPool) -> (Uuid, String) {
    chat_support::setup(pool).await;
    let org = Uuid::new_v4();
    let employee = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations (id, code, name) VALUES ($1, 'LIVE', '가상 조직')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO employees (id, employee_no, name, org_id, hire_date)
         VALUES ($1, 'LIVE1', '가상직원', $2, '2026-01-01')",
    )
    .bind(employee)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    sqlx::raw_sql(
        r#"INSERT INTO "user" (id, name, email, username) VALUES ('live', 'live', 'live@example.invalid', 'live');
           INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
             VALUES ('live-cred', 'live', 'credential', 'live', now());"#,
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app_users (issuer, subject, employee_id, org_id, role_code, data_scope)
         VALUES ('local-password', 'live', $1, $2, 'PURCHASER', 'SELF')",
    )
    .bind(employee)
    .bind(org)
    .execute(pool)
    .await
    .unwrap();
    let token = format!("live-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, updated_at)
         VALUES ($1, $1, 'live', now() + interval '1 day', now())",
    )
    .bind(&token)
    .execute(pool)
    .await
    .unwrap();
    (
        employee,
        format!("better-auth.session_token={}", cookie::sign(&token, SECRET)),
    )
}

/// 실시간 경로만 있는 서버를 띄우고 주소를 돌려준다.
async fn serve(pool: &PgPool) -> String {
    let hub = Hub::start(pool.clone(), Arc::new(config()));
    let (router, _) = chat::live_router::<Arc<Hub>>().split_for_parts();
    let app: Router = router.with_state(hub);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("ws://{address}")
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// 업그레이드를 시도한다. 성공하면 소켓, 거절이면 HTTP 상태를 돌려준다.
async fn connect(url: &str, origin: Option<&str>, cookies: &[&str]) -> Result<Socket, u16> {
    let mut request = url.into_client_request().unwrap();
    if let Some(origin) = origin {
        request
            .headers_mut()
            .insert("origin", HeaderValue::from_str(origin).unwrap());
    }
    for cookie in cookies {
        request
            .headers_mut()
            .append("cookie", HeaderValue::from_str(cookie).unwrap());
    }
    match tokio_tungstenite::connect_async(request).await {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("unexpected handshake error: {error}"),
    }
}

#[sqlx::test]
async fn upgrade_requires_exact_origin_and_path(pool: PgPool) {
    let (employee, session) = account(&pool).await;
    let base = serve(&pool).await;
    let live = format!("{base}/api/chat/live");

    // LISTEN을 시작하기 전에는 503이다. 시작을 기다린다.
    let mut socket = None;
    for _ in 0..50 {
        match connect(&live, Some(ORIGIN), &[&session]).await {
            Ok(opened) => {
                socket = Some(opened);
                break;
            }
            Err(503) => tokio::time::sleep(Duration::from_millis(100)).await,
            Err(status) => panic!("unexpected status {status}"),
        }
    }
    let mut socket = socket.expect("LISTEN did not start");
    let ready = socket.next().await.unwrap().unwrap();
    assert_eq!(
        ready,
        Message::text(format!(r#"{{"type":"ready","employeeId":"{employee}"}}"#))
    );

    // 다른 Origin, 대소문자만 다른 Origin, 끝 슬래시, Origin 없음은 403이다.
    for origin in [
        Some("http://evil.example"),
        Some("HTTP://PORTAL:8080"),
        Some("http://portal:8080/"),
        None,
    ] {
        assert_eq!(
            connect(&live, origin, &[&session]).await.err(),
            Some(403),
            "{origin:?}"
        );
    }
    // 쿼리가 붙으면 경로가 정확하지 않아 403이다. 다른 경로는 이 경로에 닿지 않는다(404).
    for query in ["?x=1", "?"] {
        assert_eq!(
            connect(&format!("{live}{query}"), Some(ORIGIN), &[&session])
                .await
                .err(),
            Some(403),
            "{query}"
        );
    }
    assert_eq!(
        connect(&format!("{live}/x"), Some(ORIGIN), &[&session])
            .await
            .err(),
        Some(404)
    );
    // 세션이 없으면 401이다. Cookie 머리글이 여러 개면 Node처럼 "; "로 이어 세션을 찾는다.
    assert_eq!(connect(&live, Some(ORIGIN), &[]).await.err(), Some(401));
    let mut joined = connect(&live, Some(ORIGIN), &["other=1", &session])
        .await
        .expect("session cookie in the second Cookie header");
    assert!(matches!(joined.next().await, Some(Ok(Message::Text(_)))));
}

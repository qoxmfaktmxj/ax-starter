#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 시험용 IdP를 띄워 `/sign-in/social`과 `/callback/local-oidc`를 확인한다.
//! 공급자 정보는 프로세스마다 한 번 받으므로(`oidc::provider`) 이 파일은 따로 된 시험 바이너리다.
//! 키 회전 시험만 서명 키를 바꾼다.

use std::{
    fs,
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration as StdDuration, SystemTime},
};

use ax_kernel::Config;
use axum::{
    Json, Router,
    body::Body,
    extract::FromRef,
    http::{Request, StatusCode, header},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use http_body_util::BodyExt as _;
use openidconnect::{
    Audience, EmptyAdditionalClaims, EndUserEmail, IssuerUrl, JsonWebKeyId, Nonce,
    PrivateSigningKey as _, StandardClaims, SubjectIdentifier,
    core::{
        CoreEdDsaPrivateSigningKey, CoreIdToken, CoreIdTokenClaims, CoreJsonWebKeySet,
        CoreJwsSigningAlgorithm,
    },
};
use serde_json::{Value, json};
use sqlx::PgPool;

use tower::ServiceExt as _;

const ORIGIN: &str = "http://portal:8080";
const CLIENT_ID: &str = "oidc-test-client";
const DEFAULT_ERROR: &str = "http://portal:8080/api/auth/error";

/// 시험용 IdP 상태. `keys[0]`이 서명 키이고 JWKS에는 `published` 키만 나간다.
struct Idp {
    issuer: String,
    keys: Mutex<Vec<(String, [u8; 32])>>,
    published: Mutex<Vec<String>>,
    id_token: Mutex<Option<String>>,
    jwks_fetches: AtomicUsize,
}

fn signing_key(kid: &str, seed: &[u8; 32]) -> CoreEdDsaPrivateSigningKey {
    // PKCS#8 Ed25519 개인 키(RFC 8410): 고정 머리말 16바이트 + seed 32바이트.
    let mut der = PKCS8_ED25519_PREFIX.to_vec();
    der.extend_from_slice(seed);
    let pem = format!(
        "-----BEGIN PRIVATE KEY-----\n{}\n-----END PRIVATE KEY-----\n",
        STANDARD.encode(der)
    );
    CoreEdDsaPrivateSigningKey::from_ed25519_pem(&pem, Some(JsonWebKeyId::new(kid.to_owned())))
        .unwrap()
}

const PKCS8_ED25519_PREFIX: [u8; 16] = [
    0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
];

impl Idp {
    fn jwks(&self) -> CoreJsonWebKeySet {
        let published = self.published.lock().unwrap().clone();
        let keys = self.keys.lock().unwrap();
        CoreJsonWebKeySet::new(
            keys.iter()
                .filter(|(kid, _)| published.contains(kid))
                .map(|(kid, seed)| signing_key(kid, seed).as_verification_key())
                .collect(),
        )
    }

    /// 새 키로 서명하고 JWKS도 새 키만 내보낸다.
    fn rotate(&self, kid: &str) {
        let seed: [u8; 32] = rand::random();
        self.keys.lock().unwrap().insert(0, (kid.to_owned(), seed));
        *self.published.lock().unwrap() = vec![kid.to_owned()];
    }

    /// 다음 토큰 응답에 실을 id_token(현재 서명 키, `owner-sub`).
    fn issue(&self, nonce: &str, include_email: bool) {
        let (kid, seed) = self.keys.lock().unwrap()[0].clone();
        let now = SystemTime::now();
        let claims = CoreIdTokenClaims::new(
            IssuerUrl::new(self.issuer.clone()).unwrap(),
            vec![Audience::new(CLIENT_ID.to_owned())],
            (now + StdDuration::from_secs(300)).into(),
            now.into(),
            StandardClaims::new(SubjectIdentifier::new("owner-sub".to_owned())).set_email(
                include_email.then(|| EndUserEmail::new("owner@example.invalid".to_owned())),
            ),
            EmptyAdditionalClaims {},
        )
        .set_nonce(Some(Nonce::new(nonce.to_owned())));
        let token = CoreIdToken::new(
            claims,
            &signing_key(&kid, &seed),
            CoreJwsSigningAlgorithm::EdDsa,
            None,
            None,
        )
        .unwrap();
        *self.id_token.lock().unwrap() = Some(token.to_string());
    }
}

/// 시험마다 tokio 런타임이 따로 돌므로 IdP는 자기 런타임을 가진 스레드에서 띄운다.
fn idp() -> &'static Arc<Idp> {
    static IDP: OnceLock<Arc<Idp>> = OnceLock::new();
    IDP.get_or_init(|| {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let idp = Arc::new(Idp {
            issuer,
            keys: Mutex::new(Vec::new()),
            published: Mutex::new(Vec::new()),
            id_token: Mutex::new(None),
            jwks_fetches: AtomicUsize::new(0),
        });
        idp.rotate("key-1");
        let state = idp.clone();
        thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                axum::serve(listener, idp_router(state)).await.unwrap();
            });
        });
        idp
    })
}

fn idp_router(idp: Arc<Idp>) -> Router {
    let discovery = idp.clone();
    let jwks = idp.clone();
    let token = idp;
    Router::new()
        .route(
            "/.well-known/openid-configuration",
            get(move || async move {
                let issuer = &discovery.issuer;
                Json(json!({
                    "issuer": issuer,
                    "authorization_endpoint": format!("{issuer}/authorize"),
                    "token_endpoint": format!("{issuer}/token"),
                    "userinfo_endpoint": format!("{issuer}/userinfo"),
                    "jwks_uri": format!("{issuer}/jwks"),
                    "response_types_supported": ["code"],
                    "subject_types_supported": ["public"],
                    "id_token_signing_alg_values_supported": ["EdDSA"],
                }))
            }),
        )
        .route(
            "/jwks",
            get(move || async move {
                jwks.jwks_fetches.fetch_add(1, Ordering::SeqCst);
                Json(serde_json::to_value(jwks.jwks()).unwrap())
            }),
        )
        .route(
            "/userinfo",
            get(|| async { Json(json!({ "sub": "different-sub" })) }),
        )
        .route(
            "/token",
            post(move |body: String| async move {
                let mut response = json!({
                    "access_token": "oidc-test-access",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                });
                if !url::form_urlencoded::parse(body.as_bytes())
                    .any(|(key, value)| key == "code" && value == "missing-id-token")
                {
                    response["id_token"] = json!(token.id_token.lock().unwrap().clone());
                }
                Json(response)
            }),
        )
}

#[derive(Clone, FromRef)]
struct State {
    db: PgPool,
    config: Arc<Config>,
}

fn config() -> Config {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/auth-vectors.json")).unwrap();
    let secret = vectors["secret"].as_str().unwrap().to_owned();
    let issuer = idp().issuer.clone();
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "APP_ORIGIN" => Some(ORIGIN.to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(secret.clone()),
        "OIDC_ISSUER" => Some(issuer.clone()),
        "OIDC_CLIENT_ID" => Some(CLIENT_ID.to_owned()),
        _ => None,
    })
    .unwrap()
}

/// 마이그레이션과 OIDC 계정 하나(`sso-owner`, subject `owner-sub`).
async fn setup(pool: &PgPool) -> Router {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        let sql = fs::read_to_string(dir.join(file)).unwrap();
        sqlx::raw_sql(&sql).execute(pool).await.unwrap();
    }
    sqlx::query(
        "INSERT INTO \"user\" (id, name, email, created_at, updated_at)
         VALUES ('sso-owner', 'owner', 'owner@example.invalid', now(), now())",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
         VALUES ('owner-oidc', 'owner-sub', 'local-oidc', 'sso-owner', now())",
    )
    .execute(pool)
    .await
    .unwrap();
    Router::from(ax_auth::router::<State>()).with_state(State {
        db: pool.clone(),
        config: Arc::new(config()),
    })
}

struct Res {
    status: StatusCode,
    location: Option<String>,
    cookies: Vec<String>,
    text: String,
}

async fn send(
    app: &Router,
    ip: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
    cookie: Option<&str>,
) -> Res {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("x-forwarded-for", ip)
        .header("origin", ORIGIN);
    if body.is_some() {
        builder = builder.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    let request = builder
        .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    Res {
        status,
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

/// 로그인을 시작하고 (state, state 쿠키 헤더 값, 저장된 state JSON 원문)을 돌려준다.
async fn start(app: &Router, pool: &PgPool, ip: &str, body: Value) -> (String, String, String) {
    let res = send(
        app,
        ip,
        "POST",
        "/api/auth/sign-in/social",
        Some(body),
        None,
    )
    .await;
    assert_eq!(res.status, StatusCode::OK, "{}", res.text);
    let url: Value = serde_json::from_str(&res.text).unwrap();
    let url = url::Url::parse(url["url"].as_str().unwrap()).unwrap();
    let state = url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .into_owned();
    let cookie = res
        .cookies
        .iter()
        .find(|c| c.starts_with("better-auth.state="))
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    let stored: String = sqlx::query_scalar("SELECT value FROM verification WHERE identifier = $1")
        .bind(format!("auth-state:{state}"))
        .fetch_one(pool)
        .await
        .unwrap();
    (state, cookie, stored)
}

fn parse(stored: &str) -> Value {
    serde_json::from_str(stored).unwrap()
}

#[sqlx::test]
async fn additional_data_cannot_plant_state_keys(pool: PgPool) {
    let app = setup(&pool).await;
    let body = json!({
        "provider": "local-oidc",
        "callbackURL": "/desktop-link",
        "additionalData": {
            "custom": "kept",
            "errorURL": "https://evil.example/",
            "newUserURL": "https://evil.example/new",
            "link": { "email": "x@example.invalid", "userId": "sso-owner" },
            "serverContext": "planted",
            "requestSignUp": "yes",
            "idTokenNonce": "planted",
            "oauthState": "planted",
            "callbackURL": "https://evil.example/cb",
        },
    });
    let (state, _, raw) = start(&app, &pool, "10.1.0.1", body).await;
    // generateState: additionalData를 펼친 뒤 아래 키를 직접 쓰고, undefined 값 키는 JSON에서 빠진다.
    // (키 순서는 body를 serde_json Map으로 읽으므로 additionalData 안에서는 이름순이다. 내부 저장값이라 응답에는 드러나지 않는다.)
    let stored = parse(&raw);
    let mut keys: Vec<&str> = stored
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        [
            "callbackURL",
            "codeVerifier",
            "custom",
            "expiresAt",
            "idTokenNonce",
            "oauthState"
        ]
    );
    assert_eq!(stored["custom"], "kept");
    assert_eq!(stored["callbackURL"], "/desktop-link");
    assert_ne!(stored["idTokenNonce"], "planted");
    assert_eq!(stored["oauthState"], state.as_str());

    // 피해자 쪽: state 쿠키가 없어 mismatch가 나도 공격자 주소가 아닌 기본 오류 주소로 간다.
    let path = format!("/api/auth/callback/local-oidc?state={state}&code=c");
    let res = send(&app, "10.1.0.2", "GET", &path, None, None).await;
    assert_eq!(res.status, StatusCode::FOUND, "{}", res.text);
    assert_eq!(
        res.location.as_deref(),
        Some(&*format!("{DEFAULT_ERROR}?error=state_mismatch"))
    );
}

#[sqlx::test]
async fn empty_error_callback_url_falls_back_to_default(pool: PgPool) {
    let app = setup(&pool).await;
    let body = json!({
        "provider": "local-oidc",
        "callbackURL": "/desktop-link",
        "errorCallbackURL": "",
        "requestSignUp": true,
    });
    let (state, cookie, raw) = start(&app, &pool, "10.2.0.1", body).await;
    let stored = parse(&raw);
    assert_eq!(stored["errorURL"], "");
    assert_eq!(stored["requestSignUp"], true);
    let path = format!("/api/auth/callback/local-oidc?state={state}&error=access_denied");
    let res = send(&app, "10.2.0.2", "GET", &path, None, Some(&cookie)).await;
    assert_eq!(res.status, StatusCode::FOUND, "{}", res.text);
    assert_eq!(
        res.location.as_deref(),
        Some(&*format!("{DEFAULT_ERROR}?error=access_denied"))
    );

    let (state, _, _) = start(
        &app,
        &pool,
        "10.2.0.3",
        json!({ "provider": "local-oidc", "callbackURL": "/x", "errorCallbackURL": "" }),
    )
    .await;
    let path = format!("/api/auth/callback/local-oidc?state={state}&code=c");
    let res = send(&app, "10.2.0.4", "GET", &path, None, None).await;
    assert_eq!(
        res.location.as_deref(),
        Some(&*format!("{DEFAULT_ERROR}?error=state_mismatch"))
    );
}

#[sqlx::test]
async fn missing_id_token_cannot_be_replaced_by_userinfo(pool: PgPool) {
    let app = setup(&pool).await;
    let body = json!({ "provider": "local-oidc", "callbackURL": "/desktop-link" });
    let (state, cookie, _) = start(&app, &pool, "10.4.0.1", body).await;
    let path = format!("/api/auth/callback/local-oidc?state={state}&code=missing-id-token");
    let res = send(&app, "10.4.0.2", "GET", &path, None, Some(&cookie)).await;
    assert_eq!(res.status, StatusCode::FOUND);
    assert_eq!(
        res.location.as_deref(),
        Some(&*format!("{DEFAULT_ERROR}?error=unable_to_get_user_info"))
    );
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM session")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 0);
}

/// 서명 키가 바뀌면 JWKS를 다시 받아 재시작 없이 로그인된다. 다시 받기는 30초에 한 번이다.
#[sqlx::test]
async fn rotated_signing_key_is_refetched_with_cooldown(pool: PgPool) {
    let app = setup(&pool).await;
    let idp = idp();
    // email이 없고 UserInfo의 sub가 달라도 서명된 ID 토큰의 계정으로 로그인한다.
    login(&app, &pool, 1, false, "/desktop-link").await;
    let owner: String = sqlx::query_scalar("SELECT user_id FROM session")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(owner, "sso-owner");
    let fetches = idp.jwks_fetches.load(Ordering::SeqCst);

    idp.rotate("key-2");
    login(&app, &pool, 2, true, "/desktop-link").await;
    assert_eq!(idp.jwks_fetches.load(Ordering::SeqCst), fetches + 1);

    // 곧바로 한 번 더 바뀌면 cooldown 동안 다시 받지 않고 실패한다(jose도 같다).
    idp.rotate("key-3");
    let failed = format!("{DEFAULT_ERROR}?error=unable_to_get_user_info");
    login(&app, &pool, 3, true, &failed).await;
    assert_eq!(idp.jwks_fetches.load(Ordering::SeqCst), fetches + 1);
}

/// 로그인 한 번(현재 서명 키로 만든 id_token)을 하고 콜백의 Location을 확인한다.
async fn login(app: &Router, pool: &PgPool, n: u8, include_email: bool, expect: &str) {
    let body = json!({ "provider": "local-oidc", "callbackURL": "/desktop-link" });
    let (state, cookie, stored) = start(app, pool, &format!("10.3.0.{n}"), body).await;
    idp().issue(
        parse(&stored)["idTokenNonce"].as_str().unwrap(),
        include_email,
    );
    let path = format!("/api/auth/callback/local-oidc?state={state}&code=c");
    let res = send(
        app,
        &format!("10.3.1.{n}"),
        "GET",
        &path,
        None,
        Some(&cookie),
    )
    .await;
    assert_eq!(res.status, StatusCode::FOUND, "{}", res.text);
    assert_eq!(res.location.as_deref(), Some(expect));
}

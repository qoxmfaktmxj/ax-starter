//! `/api/auth/*` 엔드포인트(Better Auth 1.7.7과 프로젝트 `packages/server/auth/auth.ts`).
//!
//! 처리 순서는 better-call 1.4.0 `router.mjs`와 Better Auth `api/index.mjs`를 따른다.
//! 1. 레이트리밋: 라우팅 전에 원문 경로로 센다(없는 경로도 센다).
//! 2. basePath와 경로 검사: 맞는 경로가 없으면 본문 없는 404.
//! 3. 본문 해석: 허용하지 않는 Content-Type은 415, 깨진 JSON은 400.
//! 4. originCheck(GET 이외): 쿠키가 있으면 Origin, 그리고 callbackURL 계열 값.
//! 5. before 훅: 프로젝트 훅(Bearer, 기기 연결), username 플러그인 훅.
//! 6. 엔드포인트: 스키마 검사(body 다음 query), formCsrf, 처리.
//! 7. after 훅: `/device/token` 데스크톱 세션 표시와 같은 출처 쿠키 교환.
//!
//! 오류 본문은 Better Auth `APIError` 형식(`{message, code}`, `{message}`, `{error, error_description}`)이고
//! 처리하지 못한 오류는 better-call처럼 본문 없는 500이다.

mod callback;
mod device;
mod email;
mod error;
mod get_session;
mod oidc;
mod sign_out;
mod social;
mod username;

use std::{
    net::{IpAddr, SocketAddr},
    sync::{Arc, LazyLock},
};

use ax_kernel::{
    Config,
    time::DbTime,
    validate::{is_email, received},
};
use axum::{
    body::{Body, to_bytes},
    extract::{ConnectInfo, FromRef, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
    routing::any,
};
use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::PgPool;
use url::Url;
use utoipa_axum::router::OpenApiRouter;

use crate::{
    bearer,
    cookie::{self, Attrs, SetCookie},
    ip,
    rate_limit::{self, RateKey},
    session::{self, SessionRow},
};

const BASE_PATH: &str = "/api/auth";
const BODY_MAX: usize = 2 * 1024 * 1024;
const JSON_ONLY: &[&str] = &["application/json"];
const FORM_OR_JSON: &[&str] = &["application/x-www-form-urlencoded", "application/json"];
const JSON_OR_FORM: &[&str] = &["application/json", "application/x-www-form-urlencoded"];

/// `/api/auth`와 그 아래 모든 경로. OpenAPI 계약에는 넣지 않는다(Better Auth도 openapi를 끈다).
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .route(BASE_PATH, any(dispatch))
        .route("/api/auth/{*rest}", any(dispatch))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Endpoint {
    Username,
    Email,
    SignUp,
    Social,
    Callback,
    SignOut,
    GetSession,
    DeviceCode,
    DeviceVerify,
    DeviceApprove,
    DeviceDeny,
    DeviceToken,
    Error,
}

/// better-call `findRoute`(rou3)와 끝 슬래시 규칙. `path`는 basePath를 뗀 값이다.
fn route(method: &Method, path: &str) -> Option<Endpoint> {
    let get = method == Method::GET;
    let post = method == Method::POST;
    let endpoint = match path {
        "/sign-in/username" if post => Endpoint::Username,
        "/sign-in/email" if post => Endpoint::Email,
        "/sign-up/email" if post => Endpoint::SignUp,
        "/sign-in/social" if post => Endpoint::Social,
        "/sign-out" if post => Endpoint::SignOut,
        "/get-session" if get || post => Endpoint::GetSession,
        "/device/code" if post => Endpoint::DeviceCode,
        "/device" if get => Endpoint::DeviceVerify,
        "/device/approve" if post => Endpoint::DeviceApprove,
        "/device/deny" if post => Endpoint::DeviceDeny,
        "/device/token" if post => Endpoint::DeviceToken,
        "/error" if get => Endpoint::Error,
        _ => {
            let id = path.strip_prefix("/callback/")?;
            if id.is_empty() || id.contains('/') || !(get || post) {
                return None;
            }
            Endpoint::Callback
        }
    };
    Some(endpoint)
}

fn allowed_media(endpoint: Endpoint) -> &'static [&'static str] {
    match endpoint {
        Endpoint::Email | Endpoint::SignUp | Endpoint::Callback => FORM_OR_JSON,
        Endpoint::DeviceCode => JSON_OR_FORM,
        _ => JSON_ONLY,
    }
}

/// 한 요청의 해석 결과.
pub(crate) struct Ctx {
    pub pool: PgPool,
    pub cfg: Arc<Config>,
    pub method: Method,
    /// basePath를 뗀 경로(`/callback/local-oidc` 등).
    pub path: String,
    pub headers: HeaderMap,
    /// better-call 규칙: 같은 이름이 여러 번 나오면 배열이다.
    pub query: Map<String, Value>,
    /// 해석한 본문. GET은 None, 본문이 없으면 JSON 오류로 이미 끝났다.
    pub body: Option<Value>,
    /// 원문 본문(`/device/code` 폼 중복 검사용).
    pub raw_body: Vec<u8>,
    pub ip: Option<IpAddr>,
}

impl Ctx {
    pub fn header(&self, name: &str) -> Option<String> {
        header_text(&self.headers, name)
    }

    pub fn has_header(&self, name: &str) -> bool {
        self.headers.contains_key(name)
    }

    pub fn body_field(&self, name: &str) -> Option<&Value> {
        self.body.as_ref().and_then(|body| body.get(name))
    }

    pub fn body_str(&self, name: &str) -> Option<&str> {
        self.body_field(name).and_then(Value::as_str)
    }

    pub fn query_str(&self, name: &str) -> Option<&str> {
        self.query.get(name).and_then(Value::as_str)
    }

    /// `baseURL`: 공개 주소와 basePath.
    pub fn base_url(&self) -> String {
        format!("{}{BASE_PATH}", self.cfg.app_origin.trim_end_matches('/'))
    }

    pub fn secure(&self) -> bool {
        session::is_secure(&self.cfg)
    }

    pub fn cookie_name(&self, base: &str) -> String {
        cookie::name(base, self.secure())
    }

    /// 요청 Cookie 헤더(Node처럼 여러 줄은 "; "로 잇는다).
    pub fn cookie_header(&self) -> String {
        session::cookie_header(&self.headers)
    }

    /// 서명 쿠키 값을 검증해 돌려준다(`ctx.getSignedCookie`).
    pub fn signed_cookie(&self, base: &str) -> Option<String> {
        let cookies = cookie::parse_header(&self.cookie_header());
        cookies
            .get(&self.cookie_name(base))
            .and_then(|raw| cookie::verify(raw, std::slice::from_ref(&self.cfg.signing_secret)))
    }

    /// bearer 플러그인이 Bearer 토큰을 세션 쿠키로 바꾼 뒤의 세션 토큰. 프로젝트 훅이 Bearer를
    /// 먼저 검사하므로 여기까지 온 Bearer는 데스크톱 세션의 원문 토큰이다.
    pub fn session_token(&self) -> Option<String> {
        match bearer::token(&self.headers) {
            Some(token) if !token.contains('.') => Some(token),
            _ => self.signed_cookie("session_token"),
        }
    }

    /// Better Auth `setSessionCookie`. `dont_remember`이 None이면 요청의 서명된 dont_remember 쿠키를 따른다.
    pub fn session_cookies(&self, token: &str, dont_remember: Option<bool>) -> Vec<SetCookie> {
        let dont_remember =
            dont_remember.unwrap_or_else(|| self.signed_cookie("dont_remember").is_some());
        session::session_cookies(&self.cfg, token, dont_remember)
    }

    /// Better Auth `deleteSessionCookie`: session_token, session_data, 요청에 있던 session_data 청크,
    /// dont_remember 순서로 지운다. `jar`에 이미 있던 같은 이름의 Set-Cookie는 먼저 지운다.
    pub fn delete_session_cookies(&self, jar: &mut Vec<SetCookie>) {
        expire(jar, self.expired("session_token"));
        expire(jar, self.expired("session_data"));
        jar.extend(self.session_data_chunks());
        expire(jar, self.expired("dont_remember"));
    }

    /// Better Auth `createSessionStore(...).clean()`: 요청에 있던 session_data와 그 청크 쿠키를 지운다.
    pub fn session_data_chunks(&self) -> Vec<SetCookie> {
        let base = self.cookie_name("session_data");
        let prefix = format!("{base}.");
        cookie::parse_ordered(&self.cookie_header())
            .into_iter()
            .filter(|(name, _)| {
                *name == base || name.strip_prefix(&prefix).is_some_and(chunk_index)
            })
            .map(|(name, _)| expired_named(name, self.secure()))
            .collect()
    }

    /// `expireCookie`가 쓰는 Max-Age=0 쿠키.
    pub fn expired(&self, base: &str) -> SetCookie {
        expired_named(self.cookie_name(base), self.secure())
    }
}

/// Better Auth `parseCookieChunkIndex`: 앞자리 0 없는 음이 아닌 안전 정수.
fn chunk_index(suffix: &str) -> bool {
    suffix
        .parse::<u64>()
        .is_ok_and(|index| index < (1 << 53) && index.to_string() == suffix)
}

fn expired_named(name: String, secure: bool) -> SetCookie {
    SetCookie {
        name,
        value: String::new(),
        attrs: Attrs::better_auth(Some(0), secure),
    }
}

/// `expireCookie`: 같은 이름과 그 청크의 기존 Set-Cookie를 지우고 삭제 쿠키를 붙인다.
pub(crate) fn expire(jar: &mut Vec<SetCookie>, cookie: SetCookie) {
    let chunk = format!("{}.", cookie.name);
    jar.retain(|entry| entry.name != cookie.name && !entry.name.starts_with(&chunk));
    jar.push(cookie);
}

/// 응답. 성공과 오류 모두 이 값으로 끝난다.
pub(crate) struct Reply {
    status: StatusCode,
    json: bool,
    body: Option<String>,
    headers: Vec<(HeaderName, String)>,
    cookies: Vec<SetCookie>,
}

pub(crate) type Outcome = Result<Reply, Reply>;

#[derive(Serialize)]
struct MessageBody<'a> {
    message: &'a str,
}

#[derive(Serialize)]
struct CodeBody<'a> {
    message: &'a str,
    code: &'a str,
}

#[derive(Serialize)]
struct OAuthBody<'a> {
    error: &'a str,
    error_description: &'a str,
}

impl Reply {
    pub fn json(status: StatusCode, body: &impl Serialize) -> Self {
        match serde_json::to_string(body) {
            Ok(text) => Self::raw_json(status, text),
            Err(error) => {
                tracing::error!(%error, "auth response serialization failed");
                Self::empty(StatusCode::INTERNAL_SERVER_ERROR)
            }
        }
    }

    pub fn raw_json(status: StatusCode, text: String) -> Self {
        Self {
            status,
            json: true,
            body: Some(text),
            headers: Vec::new(),
            cookies: Vec::new(),
        }
    }

    /// `new APIError(status, { message })`(프로젝트 훅).
    pub fn message(status: StatusCode, message: &str) -> Self {
        Self::json(status, &MessageBody { message })
    }

    /// `APIError.from(status, { code, message })`.
    pub fn code(status: StatusCode, code: &str, message: &str) -> Self {
        Self::json(status, &CodeBody { message, code })
    }

    /// 기기 연결 플러그인 오류(`{ error, error_description }`).
    pub fn oauth(status: StatusCode, error: &str, description: &str) -> Self {
        Self::json(
            status,
            &OAuthBody {
                error,
                error_description: description,
            },
        )
    }

    /// 본문과 Content-Type이 없는 응답(404, 처리하지 못한 오류 500).
    pub fn empty(status: StatusCode) -> Self {
        Self {
            status,
            json: false,
            body: None,
            headers: Vec::new(),
            cookies: Vec::new(),
        }
    }

    /// `ctx.redirect(url)`: 302, Content-Type application/json, 빈 본문.
    pub fn redirect(location: &str) -> Self {
        Self {
            status: StatusCode::FOUND,
            json: true,
            body: None,
            headers: vec![(header::LOCATION, location.to_owned())],
            cookies: Vec::new(),
        }
    }

    pub fn with_header(mut self, name: HeaderName, value: &str) -> Self {
        self.headers.push((name, value.to_owned()));
        self
    }

    pub fn with_cookies(mut self, cookies: impl IntoIterator<Item = SetCookie>) -> Self {
        self.cookies.extend(cookies);
        self
    }

    /// 앞서 쌓인 Set-Cookie를 이 응답의 쿠키 앞에 둔다(응답 헤더가 먼저 쌓인 순서).
    pub fn after_cookies(mut self, earlier: Vec<SetCookie>) -> Self {
        let mut cookies = earlier;
        cookies.append(&mut self.cookies);
        self.cookies = cookies;
        self
    }

    /// `metadata.noStore`: 처리 함수가 만든 응답(오류 포함)에 붙는다.
    pub fn no_store(self) -> Self {
        self.with_header(header::CACHE_CONTROL, "no-store")
            .with_header(header::PRAGMA, "no-cache")
    }

    /// after 훅이 본문만 바꾼다(`ctx.json(...)`). 헤더와 쿠키는 남는다.
    pub fn replace_body(mut self, status: StatusCode, text: String) -> Self {
        self.status = status;
        self.json = true;
        self.body = Some(text);
        self
    }
}

impl IntoResponse for Reply {
    fn into_response(self) -> Response {
        let mut response = Response::new(self.body.map_or_else(Body::empty, Body::from));
        *response.status_mut() = self.status;
        let headers = response.headers_mut();
        if self.json {
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
        }
        for (name, value) in self.headers {
            // JS Headers는 latin1 밖의 값을 받지 않는다. 그런 값은 처리하지 못한 오류로 본다.
            let Ok(value) = HeaderValue::from_bytes(value.as_bytes()) else {
                return Reply::empty(StatusCode::INTERNAL_SERVER_ERROR).into_response();
            };
            headers.insert(name, value);
        }
        for cookie in self.cookies {
            let Ok(value) = HeaderValue::from_str(&cookie.to_string()) else {
                return Reply::empty(StatusCode::INTERNAL_SERVER_ERROR).into_response();
            };
            headers.append(header::SET_COOKIE, value);
        }
        response
    }
}

/// DB 오류는 Better Auth 라우터처럼 본문 없는 500으로 끝낸다.
pub(crate) fn db_failed(error: &sqlx::Error) -> Reply {
    tracing::error!(%error, "auth query failed");
    Reply::empty(StatusCode::INTERNAL_SERVER_ERROR)
}

async fn dispatch(
    State(pool): State<PgPool>,
    State(cfg): State<Arc<Config>>,
    request: Request,
) -> Response {
    let (parts, body) = request.into_parts();
    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|info| info.0.ip());
    let client = client_ip(&parts.headers, peer);
    let raw_path = parts.uri.path();
    if let Err(retry) = rate_limit::check(&RateKey::new(client), raw_path) {
        return retry.into_response();
    }
    let not_found = || Reply::empty(StatusCode::NOT_FOUND).into_response();
    let Some(path) = raw_path
        .strip_prefix(BASE_PATH)
        .filter(|p| p.starts_with('/'))
    else {
        return not_found();
    };
    if path.contains("//") {
        return not_found();
    }
    let Some(endpoint) = route(&parts.method, path) else {
        return not_found();
    };
    let query = parse_query(parts.uri.query().unwrap_or_default());
    let has_body = parts.method != Method::GET && parts.method != Method::HEAD;
    let raw_body = if has_body {
        match to_bytes(body, BODY_MAX).await {
            Ok(bytes) => bytes.to_vec(),
            Err(_) => return Reply::empty(StatusCode::PAYLOAD_TOO_LARGE).into_response(),
        }
    } else {
        Vec::new()
    };
    let parsed = if has_body {
        match parse_body(&parts.headers, &raw_body, allowed_media(endpoint)) {
            Ok(value) => Some(value),
            Err(reply) => return reply.into_response(),
        }
    } else {
        None
    };
    let ctx = Ctx {
        pool,
        cfg,
        method: parts.method,
        path: path.to_owned(),
        headers: parts.headers,
        query,
        body: parsed,
        raw_body,
        ip: client,
    };
    run(&ctx, endpoint)
        .await
        .unwrap_or_else(|reply| reply)
        .into_response()
}

async fn run(ctx: &Ctx, endpoint: Endpoint) -> Outcome {
    origin_check(ctx)?;
    bearer_hook(ctx).await?;
    match endpoint {
        Endpoint::Username => username::sign_in(ctx).await,
        Endpoint::Email => email::sign_in(ctx).await,
        Endpoint::SignUp => email::sign_up(ctx).await,
        Endpoint::Social => social::sign_in(ctx).await,
        Endpoint::Callback => callback::handle(ctx).await,
        Endpoint::SignOut => sign_out::handle(ctx).await,
        Endpoint::GetSession => get_session::handle(ctx).await,
        Endpoint::DeviceCode => device::code(ctx).await,
        Endpoint::DeviceVerify => device::verify(ctx).await,
        Endpoint::DeviceApprove => device::decide(ctx, true).await,
        Endpoint::DeviceDeny => device::decide(ctx, false).await,
        Endpoint::DeviceToken => device::token(ctx).await,
        Endpoint::Error => error::handle(ctx),
    }
}

/// Next는 X-Forwarded-For가 없으면 소켓 주소를 넣는다(`base-server.js`). Better Auth는 그 헤더를 읽는다.
fn client_ip(headers: &HeaderMap, peer: Option<IpAddr>) -> Option<IpAddr> {
    if headers.contains_key("x-forwarded-for") {
        return ip::client_ip(headers);
    }
    let peer = peer?.to_canonical();
    let mut emulated = HeaderMap::new();
    emulated.insert(
        "x-forwarded-for",
        HeaderValue::from_str(&peer.to_string()).ok()?,
    );
    ip::client_ip(&emulated)
}

/// `Headers.get`: 같은 이름은 ", "로 잇고 바이트는 latin1로 읽는다.
pub(crate) fn header_text(headers: &HeaderMap, name: &str) -> Option<String> {
    let mut values = headers.get_all(name).iter().peekable();
    values.peek()?;
    Some(
        values
            .map(|value| {
                value
                    .as_bytes()
                    .iter()
                    .map(|&b| char::from(b))
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join(", "),
    )
}

/// `url.searchParams.forEach`로 만든 better-call query 객체.
fn parse_query(raw: &str) -> Map<String, Value> {
    let mut query = Map::new();
    for (key, value) in url::form_urlencoded::parse(raw.as_bytes()) {
        let value = Value::String(value.into_owned());
        match query.get_mut(key.as_ref()) {
            Some(Value::Array(values)) => values.push(value),
            Some(existing) => {
                let first = existing.take();
                *existing = Value::Array(vec![first, value]);
            }
            None => {
                query.insert(key.into_owned(), value);
            }
        }
    }
    query
}

static JSON_CONTENT_TYPE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^application/([a-z0-9.+-]*\+)?json").ok());

/// better-call `getBody`.
fn parse_body(headers: &HeaderMap, raw: &[u8], allowed: &[&str]) -> Result<Value, Reply> {
    let content_type = header_text(headers, "content-type").unwrap_or_default();
    let normalized = content_type.to_lowercase();
    let base = normalized.split(';').next().unwrap_or_default().trim();
    if !allowed.iter().any(|a| base == *a || base.contains(a)) {
        let message = if normalized.is_empty() {
            format!(
                "Content-Type is required. Allowed types: {}",
                allowed.join(", ")
            )
        } else {
            format!(
                "Content-Type \"{content_type}\" is not allowed. Allowed types: {}",
                allowed.join(", ")
            )
        };
        return Err(Reply::code(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "UNSUPPORTED_MEDIA_TYPE",
            &message,
        ));
    }
    let is_json = JSON_CONTENT_TYPE
        .as_ref()
        .is_some_and(|re| re.is_match(&normalized));
    if is_json {
        return serde_json::from_slice(raw).map_err(|_| {
            Reply::code(
                StatusCode::BAD_REQUEST,
                "BAD_REQUEST",
                "Invalid JSON in request body",
            )
        });
    }
    if normalized.contains("application/x-www-form-urlencoded") {
        let mut form = Map::new();
        for (key, value) in url::form_urlencoded::parse(raw) {
            form.insert(key.into_owned(), Value::String(value.into_owned()));
        }
        return Ok(Value::Object(form));
    }
    Ok(Value::String(String::from_utf8_lossy(raw).into_owned()))
}

/// 허용 출처: `trustedOrigins = [APP_ORIGIN]`의 origin.
fn app_origin(cfg: &Config) -> String {
    Url::parse(&cfg.app_origin).map_or_else(
        |_| cfg.app_origin.clone(),
        |url| url.origin().ascii_serialization(),
    )
}

/// Better Auth `matchesOriginPattern`(와일드카드 없는 http 출처 하나).
pub(crate) fn is_trusted(cfg: &Config, url: &str, allow_relative: bool) -> bool {
    if url.starts_with('/') {
        return allow_relative && is_safe_relative(url);
    }
    Url::parse(url).is_ok_and(|parsed| {
        let origin = parsed.origin();
        origin.is_tuple() && origin.ascii_serialization() == app_origin(cfg)
    })
}

/// Better Auth `isSafeRelativeURL`.
fn is_safe_relative(value: &str) -> bool {
    let control = |c: char| c <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&c);
    if !value.starts_with('/')
        || value.starts_with("//")
        || value.contains('\\')
        || value.chars().any(control)
    {
        return false;
    }
    let path = value.split(['?', '#']).next().unwrap_or_default();
    let lower = path.to_ascii_lowercase();
    if lower.contains("%2f") || lower.contains("%5c") {
        return false;
    }
    let Ok(reference) = Url::parse("https://better-auth.invalid") else {
        return false;
    };
    reference
        .join(value)
        .is_ok_and(|joined| joined.origin() == reference.origin())
}

/// JS 참/거짓 판정.
pub(crate) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

/// `validateOrigin`: 쿠키가 있거나 `force`면 Origin(없으면 Referer)이 허용 출처여야 한다.
pub(crate) fn validate_origin(ctx: &Ctx, force: bool) -> Result<(), Reply> {
    if !force && !ctx.has_header("cookie") {
        return Ok(());
    }
    let origin = ctx
        .header("origin")
        .filter(|o| !o.is_empty())
        .or_else(|| ctx.header("referer"))
        .unwrap_or_default();
    if origin.is_empty() || origin == "null" {
        return Err(Reply::code(
            StatusCode::FORBIDDEN,
            "MISSING_OR_NULL_ORIGIN",
            "Missing or null Origin",
        ));
    }
    if !is_trusted(&ctx.cfg, &origin, false) {
        return Err(Reply::code(
            StatusCode::FORBIDDEN,
            "INVALID_ORIGIN",
            "Invalid origin",
        ));
    }
    Ok(())
}

/// `originCheckMiddleware`.
fn origin_check(ctx: &Ctx) -> Result<(), Reply> {
    if ctx.method == Method::GET || ctx.method == Method::HEAD || ctx.method == Method::OPTIONS {
        return Ok(());
    }
    validate_origin(ctx, false)?;
    let callback = ctx
        .body_field("callbackURL")
        .filter(|v| truthy(Some(v)))
        .or_else(|| ctx.query.get("callbackURL"));
    let checks = [
        (callback, "callbackURL", "INVALID_CALLBACK_URL"),
        (
            ctx.body_field("redirectTo"),
            "redirectURL",
            "INVALID_REDIRECT_URL",
        ),
        (
            ctx.body_field("errorCallbackURL"),
            "errorCallbackURL",
            "INVALID_ERROR_CALLBACK_URL",
        ),
        (
            ctx.body_field("newUserCallbackURL"),
            "newUserCallbackURL",
            "INVALID_NEW_USER_CALLBACK_URL",
        ),
    ];
    for (value, label, code) in checks {
        if !truthy(value) {
            continue;
        }
        let Some(url) = value.and_then(Value::as_str) else {
            return Err(Reply::message(
                StatusCode::BAD_REQUEST,
                &format!("Invalid {label}: expected a string"),
            ));
        };
        if !is_trusted(&ctx.cfg, url, true) {
            return Err(Reply::code(
                StatusCode::FORBIDDEN,
                code,
                &format!("Invalid {label}"),
            ));
        }
    }
    Ok(())
}

/// 프로젝트 `hooks.before`의 Bearer 검사: 만료 전 데스크톱 세션의 원문 토큰만 받는다.
async fn bearer_hook(ctx: &Ctx) -> Result<(), Reply> {
    let Some(token) = bearer::token(&ctx.headers) else {
        return Ok(());
    };
    let found = bearer::is_desktop_session(&ctx.pool, &token, DbTime(session::now()))
        .await
        .map_err(|error| db_failed(&error))?;
    if found {
        Ok(())
    } else {
        Err(Reply::message(
            StatusCode::UNAUTHORIZED,
            "유효한 데스크톱 세션이 필요합니다.",
        ))
    }
}

/// 스키마 필드 형식(zod v4 메시지).
#[derive(Clone, Copy)]
pub(crate) enum Ty {
    Str,
    NonEmpty,
    Email,
    Bool,
    Literal(&'static str),
    /// `z.enum(...).or(z.string())`.
    StrUnion,
    StrArray,
    AnyRecord,
    /// `additionalAuthorizationParamsSchema`.
    AuthParams,
    /// `socialSignInBodySchema.idToken`.
    IdToken,
}

pub(crate) struct Field(pub &'static str, pub Ty, pub bool);

const RESERVED_PARAMS: [&str; 8] = [
    "state",
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "nonce",
    "scope",
];

fn expected(kind: &str, value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected {kind}, received {}",
        received(value)
    )
}

fn check_field(path: &str, ty: Ty, value: Option<&Value>, issues: &mut Vec<String>) {
    let mut push = |path: &str, message: String| issues.push(format!("[{path}] {message}"));
    match ty {
        Ty::Str => {
            if !matches!(value, Some(Value::String(_))) {
                push(path, expected("string", value));
            }
        }
        Ty::NonEmpty => match value {
            Some(Value::String(s)) if s.is_empty() => push(
                path,
                "Too small: expected string to have >=1 characters".to_owned(),
            ),
            Some(Value::String(_)) => {}
            _ => push(path, expected("string", value)),
        },
        Ty::Email => match value {
            Some(Value::String(s)) if !is_email(s) => {
                push(path, "Invalid email address".to_owned());
            }
            Some(Value::String(_)) => {}
            _ => push(path, expected("string", value)),
        },
        Ty::Bool => {
            if !matches!(value, Some(Value::Bool(_))) {
                push(path, expected("boolean", value));
            }
        }
        Ty::Literal(literal) => {
            if value.and_then(Value::as_str) != Some(literal) {
                push(path, format!("Invalid input: expected \"{literal}\""));
            }
        }
        Ty::StrUnion => {
            if !matches!(value, Some(Value::String(_))) {
                push(path, "Invalid input".to_owned());
            }
        }
        Ty::StrArray => match value {
            Some(Value::Array(items)) => {
                for (index, item) in items.iter().enumerate() {
                    if !item.is_string() {
                        push(&format!("{path}.{index}"), expected("string", Some(item)));
                    }
                }
            }
            _ => push(path, expected("array", value)),
        },
        Ty::AnyRecord => {
            if !matches!(value, Some(Value::Object(_))) {
                push(path, expected("record", value));
            }
        }
        Ty::AuthParams => match value {
            Some(Value::Object(map)) => {
                let before = issues.len();
                for (key, item) in map {
                    if !item.is_string() {
                        issues.push(format!("[{path}.{key}] {}", expected("string", Some(item))));
                    }
                }
                if issues.len() == before
                    && map.keys().any(|k| RESERVED_PARAMS.contains(&k.as_str()))
                {
                    issues.push(format!(
                        "[{path}] additionalParams cannot include reserved OAuth parameters: {}",
                        RESERVED_PARAMS.join(", ")
                    ));
                }
            }
            _ => push(path, expected("record", value)),
        },
        Ty::IdToken => match value {
            Some(Value::Object(map)) => {
                for (name, ty, optional) in [
                    ("token", Ty::Str, false),
                    ("nonce", Ty::Str, true),
                    ("accessToken", Ty::Str, true),
                    ("refreshToken", Ty::Str, true),
                ] {
                    let item = map.get(name);
                    if item.is_none() && optional {
                        continue;
                    }
                    check_field(&format!("{path}.{name}"), ty, item, issues);
                }
                if let Some(item) = map.get("expiresAt")
                    && !item.is_number()
                {
                    issues.push(format!(
                        "[{path}.expiresAt] {}",
                        expected("number", Some(item))
                    ));
                }
                if let Some(item) = map.get("user")
                    && !item.is_object()
                {
                    issues.push(format!("[{path}.user] {}", expected("object", Some(item))));
                }
            }
            _ => push(path, expected("object", value)),
        },
    }
}

/// better-call `runValidation`의 메시지(`[body.field] ...`를 "; "로 잇는다).
pub(crate) fn check_object(
    target: &str,
    value: Option<&Value>,
    fields: &[Field],
    optional: bool,
) -> Result<(), String> {
    let map = match value {
        None if optional => return Ok(()),
        Some(Value::Object(map)) => map,
        other => return Err(format!("[{target}] {}", expected("object", other))),
    };
    let mut issues = Vec::new();
    for Field(name, ty, field_optional) in fields {
        let item = map.get(*name);
        if item.is_none() && *field_optional {
            continue;
        }
        check_field(&format!("{target}.{name}"), *ty, item, &mut issues);
    }
    if issues.is_empty() {
        Ok(())
    } else {
        Err(issues.join("; "))
    }
}

/// 스키마 검사 실패의 기본 응답.
pub(crate) fn validation_error(message: &str) -> Reply {
    Reply::code(StatusCode::BAD_REQUEST, "VALIDATION_ERROR", message)
}

/// body 스키마 검사.
pub(crate) fn check_body(ctx: &Ctx, fields: &[Field], optional: bool) -> Result<(), Reply> {
    check_object("body", ctx.body.as_ref(), fields, optional).map_err(|m| validation_error(&m))
}

/// JS `String.prototype.length`(UTF-16 코드 단위 수).
pub(crate) fn js_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// JS `Date#toISOString`(밀리초 세 자리, UTC).
pub(crate) fn iso(time: DbTime) -> String {
    let t = time.0.to_offset(time::UtcOffset::UTC);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        t.year(),
        u8::from(t.month()),
        t.day(),
        t.hour(),
        t.minute(),
        t.second(),
        t.millisecond()
    )
}

/// `user` 행.
pub(crate) struct UserRow {
    pub id: String,
    pub name: String,
    pub email: String,
    pub email_verified: bool,
    pub image: Option<String>,
    pub created_at: DbTime,
    pub updated_at: DbTime,
    pub username: Option<String>,
    pub display_username: Option<String>,
}

/// `parseUserOutput` 결과. 키 순서는 Drizzle 스키마 순서와 같고 `id`가 마지막이다.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserOut<'a> {
    name: &'a str,
    email: &'a str,
    email_verified: bool,
    image: Option<&'a str>,
    created_at: String,
    updated_at: String,
    username: Option<&'a str>,
    display_username: Option<&'a str>,
    id: &'a str,
}

impl UserRow {
    pub fn output(&self) -> UserOut<'_> {
        UserOut {
            name: &self.name,
            email: &self.email,
            email_verified: self.email_verified,
            image: self.image.as_deref(),
            created_at: iso(self.created_at),
            updated_at: iso(self.updated_at),
            username: self.username.as_deref(),
            display_username: self.display_username.as_deref(),
            id: &self.id,
        }
    }
}

/// `parseSessionOutput` 결과(`desktopAuthorized`는 내보내지 않는다).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionOut<'a> {
    expires_at: String,
    token: &'a str,
    created_at: String,
    updated_at: String,
    ip_address: Option<&'a str>,
    user_agent: Option<&'a str>,
    user_id: &'a str,
    id: &'a str,
}

pub(crate) fn session_output(row: &SessionRow) -> SessionOut<'_> {
    SessionOut {
        expires_at: iso(row.expires_at),
        token: &row.token,
        created_at: iso(row.created_at),
        updated_at: iso(row.updated_at),
        ip_address: row.ip_address.as_deref(),
        user_agent: row.user_agent.as_deref(),
        user_id: &row.user_id,
        id: &row.id,
    }
}

pub(crate) async fn user_by_id(pool: &PgPool, id: &str) -> Result<Option<UserRow>, Reply> {
    sqlx::query_as!(
        UserRow,
        r#"SELECT id, name, email, email_verified, image, created_at AS "created_at: DbTime",
                  updated_at AS "updated_at: DbTime", username, display_username
           FROM "user" WHERE id = $1"#,
        id,
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_failed(&error))
}

/// `createSession`과 `setSessionCookie`. `remember`가 false면 1일 세션과 dont_remember 쿠키다.
pub(crate) async fn create_session(
    ctx: &Ctx,
    user_id: &str,
    remember: bool,
) -> Result<SessionRow, Reply> {
    let mut tx = ax_kernel::db::begin(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?;
    let ua = ctx.header("user-agent");
    let (row, _) = session::create(
        &mut tx,
        &ctx.cfg,
        user_id,
        remember,
        false,
        ctx.ip,
        ua.as_deref(),
    )
    .await
    .map_err(|_| Reply::empty(StatusCode::INTERNAL_SERVER_ERROR))?;
    tx.commit().await.map_err(|error| db_failed(&error))?;
    Ok(row)
}

/// 비밀번호 로그인 공통 응답(`{ redirect, token, url, user }`, callbackURL이 있으면 Location).
pub(crate) fn sign_in_reply(ctx: &Ctx, row: &SessionRow, user: &UserRow, remember: bool) -> Reply {
    #[derive(Serialize)]
    struct Body<'a> {
        redirect: bool,
        token: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        url: Option<&'a str>,
        user: UserOut<'a>,
    }
    let callback = ctx.body_str("callbackURL");
    let reply = Reply::json(
        StatusCode::OK,
        &Body {
            redirect: callback.is_some_and(|c| !c.is_empty()),
            token: &row.token,
            url: callback,
            user: user.output(),
        },
    )
    .with_cookies(ctx.session_cookies(&row.token, Some(!remember)));
    match callback.filter(|c| !c.is_empty()) {
        Some(location) => reply.with_header(header::LOCATION, location),
        None => reply,
    }
}

/// scrypt 한 번이 메모리 32MB를 쓴다. 로그인 전 요청이 몰려도 서버 메모리가 고갈되지 않게 동시 실행을 제한한다.
const HASH_SLOTS: usize = 4;
static HASH_PERMITS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(HASH_SLOTS);

async fn hash_task<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> Result<T, tokio::task::JoinError> {
    let permit = HASH_PERMITS.acquire().await;
    // 요청이 취소돼도 계산이 끝날 때까지 자리를 차지하도록 작업이 permit을 갖는다.
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        work()
    })
    .await
}

/// `password.verify`. 저장값이 `salt:key` 형식이 아니면 TS처럼 처리하지 못한 오류(빈 500)다.
pub(crate) async fn verify_password(password: &str, stored: &str) -> Result<bool, Reply> {
    let mut parts = stored.split(':');
    let well_formed = matches!((parts.next(), parts.next()), (Some(salt), Some(key)) if !salt.is_empty() && !key.is_empty());
    if !well_formed {
        tracing::error!("stored password hash is malformed");
        return Err(Reply::empty(StatusCode::INTERNAL_SERVER_ERROR));
    }
    let (password, stored) = (password.to_owned(), stored.to_owned());
    hash_task(move || crate::password::verify(&password, &stored))
        .await
        .map_err(|_| Reply::empty(StatusCode::INTERNAL_SERVER_ERROR))
}

/// 사용자가 없을 때도 같은 시간을 쓰도록 해시를 한 번 계산한다(`password.hash`).
pub(crate) async fn burn_hash(password: &str) {
    let password = password.to_owned();
    if hash_task(move || crate::password::hash(&password))
        .await
        .is_err()
    {
        tracing::error!("password hash task failed");
    }
}

/// `assertPasswordNotTooLong`(최대 128자).
pub(crate) fn password_not_too_long(password: &str) -> Result<(), Reply> {
    if js_len(password) > 128 {
        return Err(Reply::code(
            StatusCode::BAD_REQUEST,
            "PASSWORD_TOO_LONG",
            "Password too long",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod hash_task_tests {
    #![allow(clippy::unwrap_used)]

    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use super::{HASH_SLOTS, hash_task};

    #[tokio::test]
    async fn limits_concurrent_password_hashes() {
        let running = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let tasks: Vec<_> = (0..HASH_SLOTS * 4)
            .map(|_| {
                let (running, peak) = (running.clone(), peak.clone());
                tokio::spawn(hash_task(move || {
                    peak.fetch_max(running.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    running.fetch_sub(1, Ordering::SeqCst);
                }))
            })
            .collect();
        for task in tasks {
            task.await.unwrap().unwrap();
        }
        assert_eq!(peak.load(Ordering::SeqCst), HASH_SLOTS);
    }
}

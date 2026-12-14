//! 세션 조회, 갱신, 생성(Better Auth 1.7.7 `api/routes/session.mjs` `getSession`,
//! `db/internal-adapter.mjs` `createSession`, `cookies/index.mjs` `setSessionCookie`).
//!
//! 프로젝트 설정: `expiresIn` 7일, `updateAge` 1일, cookieCache 꺼짐, `deferSessionRefresh` 없음.

use std::{net::IpAddr, slice};

use ax_kernel::{ApiProblem, Config, db::Tx, time::DbTime};
use axum::http::{HeaderMap, StatusCode, header};
use rand::{Rng as _, distr::Alphanumeric};
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};

use crate::{
    bearer,
    cookie::{self, Attrs, SetCookie},
    ip,
};

const EXPIRES_IN: Duration = Duration::days(7);
const EXPIRES_IN_SECONDS: i64 = 604_800;
const UPDATE_AGE: Duration = Duration::days(1);
/// rememberMe=false 세션의 DB 만료(`createSession`의 `dontRememberMe`).
const DONT_REMEMBER_EXPIRES_IN: Duration = Duration::days(1);

/// `session` 행. 토큰이 로그에 남지 않도록 `Debug`를 구현하지 않는다.
pub struct SessionRow {
    pub id: String,
    pub token: String,
    pub user_id: String,
    pub expires_at: DbTime,
    pub created_at: DbTime,
    pub updated_at: DbTime,
    pub ip_address: Option<String>,
    pub user_agent: Option<String>,
    pub desktop_authorized: bool,
}

/// 세션을 읽는 경로.
pub enum RefreshMode {
    /// `/api/auth/get-session` 응답. 갱신하면 DB와 세션 쿠키를 함께 바꾸고 만료되면 삭제 쿠키를 보낸다.
    /// `disable_refresh`는 `get-session?disableRefresh=true`에서 온다.
    GetSession { disable_refresh: bool },
    /// 업무 API의 세션 확인(TS `auth.api.getSession` 내부 호출). DB만 갱신하고 쿠키는 보내지 않는다.
    Internal,
}

/// 조회 결과. 호출한 핸들러가 `set_cookies`를 응답에 붙인다.
pub struct Resolved {
    pub session: Option<SessionRow>,
    pub set_cookies: Vec<SetCookie>,
}

/// 요청의 세션을 찾는다. Bearer가 있으면 쿠키보다 우선하고, 만료 전 데스크톱 세션이 아니면
/// 유효한 쿠키가 함께 있어도 401이다.
pub async fn resolve(
    pool: &PgPool,
    headers: &HeaderMap,
    cfg: &Config,
    mode: RefreshMode,
) -> Result<Resolved, ApiProblem> {
    let now = now();
    let secure = is_secure(cfg);
    let secrets = slice::from_ref(&cfg.signing_secret);
    let cookies = cookie::parse_header(&cookie_header(headers));
    let signed = |base: &str| {
        cookies
            .get(&cookie::name(base, secure))
            .and_then(|raw| cookie::verify(raw, secrets))
    };
    let get_session = matches!(mode, RefreshMode::GetSession { .. });
    let mut token = signed("session_token");
    if let Some(bearer) = bearer::token(headers) {
        let desktop = bearer::is_desktop_session(pool, &bearer, DbTime(now))
            .await
            .map_err(|error| db_error(&error))?;
        if !desktop {
            return Err(rejected(
                get_session,
                "UNAUTHORIZED",
                "유효한 데스크톱 세션이 필요합니다.",
            ));
        }
        // bearer 플러그인은 `.`이 없는 원문 토큰만 서명해 세션 쿠키로 바꾼다. DB 토큰에는 `.`이 없다.
        if !bearer.contains('.') {
            token = Some(bearer);
        }
    }
    let Some(token) = token else {
        return Ok(Resolved {
            session: None,
            set_cookies: Vec::new(),
        });
    };
    let dont_remember = signed("dont_remember").is_some();
    let found = find(pool, &token).await?;
    let Some(row) = found else {
        return Ok(Resolved {
            session: None,
            set_cookies: delete_cookies(get_session, secure),
        });
    };
    if row.expires_at.0 < now {
        sqlx::query!("DELETE FROM session WHERE token = $1", token)
            .execute(pool)
            .await
            .map_err(|error| db_error(&error))?;
        return Ok(Resolved {
            session: None,
            set_cookies: delete_cookies(get_session, secure),
        });
    }
    let disable_refresh = matches!(
        mode,
        RefreshMode::GetSession {
            disable_refresh: true
        }
    );
    let due = row.expires_at.0 - EXPIRES_IN + UPDATE_AGE <= now;
    if dont_remember || disable_refresh || !due {
        return Ok(Resolved {
            session: Some(row),
            set_cookies: Vec::new(),
        });
    }
    let Some(row) = extend(pool, &token, now).await? else {
        // 조회와 갱신 사이에 행이 지워졌다.
        return Err(rejected(
            get_session,
            "FAILED_TO_GET_SESSION",
            "Failed to get session",
        ));
    };
    let set_cookies = if get_session {
        vec![session_cookie(
            &token,
            &cfg.signing_secret,
            secure,
            Some(EXPIRES_IN_SECONDS),
        )]
    } else {
        Vec::new()
    };
    Ok(Resolved {
        session: Some(row),
        set_cookies,
    })
}

/// 로그인 세션을 만든다. `remember`가 false면 DB 만료는 1일이고 세션 쿠키에 Max-Age가 없으며
/// 서명된 `dont_remember` 쿠키를 함께 보낸다. `ip`는 [`ip::client_ip`] 결과다.
pub async fn create(
    tx: &mut Tx,
    cfg: &Config,
    user_id: &str,
    remember: bool,
    desktop_authorized: bool,
    ip: Option<IpAddr>,
    ua: Option<&str>,
) -> Result<(SessionRow, Vec<SetCookie>), ApiProblem> {
    let now = now();
    let expires_at = now
        + if remember {
            EXPIRES_IN
        } else {
            DONT_REMEMBER_EXPIRES_IN
        };
    let (id, token) = (random_id(), random_id());
    let ip_address = ip.map(ip::session_text).unwrap_or_default();
    let row = sqlx::query_as!(
        SessionRow,
        r#"INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at, ip_address,
                                user_agent, desktop_authorized)
           VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)
           RETURNING id, token, user_id, expires_at AS "expires_at: DbTime",
                     created_at AS "created_at: DbTime", updated_at AS "updated_at: DbTime",
                     ip_address, user_agent, desktop_authorized"#,
        id,
        token,
        user_id,
        DbTime(expires_at) as _,
        DbTime(now) as _,
        ip_address,
        ua.unwrap_or_default(),
        desktop_authorized,
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let cookies = session_cookies(cfg, &row.token, !remember);
    Ok((row, cookies))
}

/// Better Auth `setSessionCookie`: `dont_remember`이면 Max-Age 없는 세션 쿠키와 서명된
/// `dont_remember` 쿠키, 아니면 Max-Age=604800 세션 쿠키 하나다.
pub fn session_cookies(cfg: &Config, token: &str, dont_remember: bool) -> Vec<SetCookie> {
    let secure = is_secure(cfg);
    let mut cookies = vec![session_cookie(
        token,
        &cfg.signing_secret,
        secure,
        (!dont_remember).then_some(EXPIRES_IN_SECONDS),
    )];
    if dont_remember {
        cookies.push(SetCookie {
            name: cookie::name("dont_remember", secure),
            value: cookie::sign("true", &cfg.signing_secret),
            attrs: Attrs::better_auth(None, secure),
        });
    }
    cookies
}

async fn find(pool: &PgPool, token: &str) -> Result<Option<SessionRow>, ApiProblem> {
    // Better Auth findSession은 사용자 행이 없으면 세션도 없다고 본다.
    sqlx::query_as!(
        SessionRow,
        r#"SELECT s.id, s.token, s.user_id, s.expires_at AS "expires_at: DbTime",
                  s.created_at AS "created_at: DbTime", s.updated_at AS "updated_at: DbTime",
                  s.ip_address, s.user_agent, s.desktop_authorized
           FROM session s JOIN "user" u ON u.id = s.user_id
           WHERE s.token = $1"#,
        token,
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))
}

async fn extend(
    pool: &PgPool,
    token: &str,
    now: OffsetDateTime,
) -> Result<Option<SessionRow>, ApiProblem> {
    sqlx::query_as!(
        SessionRow,
        r#"UPDATE session SET expires_at = $2, updated_at = $3 WHERE token = $1
           RETURNING id, token, user_id, expires_at AS "expires_at: DbTime",
                     created_at AS "created_at: DbTime", updated_at AS "updated_at: DbTime",
                     ip_address, user_agent, desktop_authorized"#,
        token,
        DbTime(now + EXPIRES_IN) as _,
        DbTime(now) as _,
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))
}

fn session_cookie(token: &str, secret: &str, secure: bool, max_age: Option<i64>) -> SetCookie {
    SetCookie {
        name: cookie::name("session_token", secure),
        value: cookie::sign(token, secret),
        attrs: Attrs::better_auth(max_age, secure),
    }
}

/// Better Auth `deleteSessionCookie`: session_token, session_data, dont_remember를 Max-Age=0으로 지운다.
fn delete_cookies(get_session: bool, secure: bool) -> Vec<SetCookie> {
    if !get_session {
        return Vec::new();
    }
    ["session_token", "session_data", "dont_remember"]
        .into_iter()
        .map(|base| SetCookie {
            name: cookie::name(base, secure),
            value: String::new(),
            attrs: Attrs::better_auth(Some(0), secure),
        })
        .collect()
}

/// get-session은 Better Auth 오류 본문의 code/message를, 업무 API는 TS `resolveRequestContext`의
/// 401(`UNAUTHENTICATED`)을 쓴다.
fn rejected(get_session: bool, code: &str, message: &str) -> ApiProblem {
    if get_session {
        ApiProblem::new(StatusCode::UNAUTHORIZED, code, message)
    } else {
        ApiProblem::unauthorized()
    }
}

pub(crate) fn db_error(error: &sqlx::Error) -> ApiProblem {
    tracing::error!(%error, "session query failed");
    ApiProblem::internal()
}

/// 같은 이름의 Cookie 헤더는 Node처럼 "; "로 잇고 바이트를 latin1로 읽는다.
pub(crate) fn cookie_header(headers: &HeaderMap) -> String {
    headers
        .get_all(header::COOKIE)
        .iter()
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|&b| char::from(b))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Better Auth `createCookieGetter`: baseURL이 https면 `__Secure-` 접두사와 Secure를 쓴다.
pub(crate) fn is_secure(cfg: &Config) -> bool {
    cfg.app_origin.starts_with("https://")
}

/// JS `Date`처럼 밀리초까지만 쓴다.
pub(crate) fn now() -> OffsetDateTime {
    let now = OffsetDateTime::now_utc();
    now.replace_millisecond(now.millisecond()).unwrap_or(now)
}

/// Better Auth `generateId(32)`: a-z, A-Z, 0-9 32자.
pub(crate) fn random_id() -> String {
    rand::rng()
        .sample_iter(Alphanumeric)
        .take(32)
        .map(char::from)
        .collect()
}

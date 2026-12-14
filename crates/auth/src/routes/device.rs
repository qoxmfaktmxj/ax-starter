//! 기기 연결(RFC 8628) 엔드포인트(Better Auth 1.7.7 `plugins/device-authorization/routes.mjs`)와
//! 프로젝트 훅(`packages/server/auth/auth.ts` `hooks`, `getDesktopReviewer`).
//!
//! - `POST /device/code`: 데스크톱 앱이 코드를 받는다. `client_id`는 `isu-workspace`만 받는다.
//! - `GET /device`: 브라우저 검토 화면이 사용자 코드를 확인하고 처음 본 세션에 묶는다.
//! - `POST /device/approve`, `/device/deny`: 묶인 세션의 사용자만 결정한다.
//! - `POST /device/token`: 승인된 코드를 데스크톱 세션으로 바꾼다. after 훅이 `desktop_authorized`를 켠다.

use axum::http::StatusCode;
use rand::{Rng as _, distr::Alphanumeric};
use serde::Serialize;
use serde_json::Value;
use time::Duration;

use super::{
    Ctx, Field, Outcome, Reply, Ty, check_body, check_object, create_session, db_failed,
    validation_error,
};
use crate::session::{self, RefreshMode, SessionRow};
use ax_kernel::time::DbTime;

const CLIENT_ID: &str = "isu-workspace";
const CHARSET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const EXPIRES_IN_MS: i64 = 5 * 60 * 1000;
const INTERVAL_MS: i32 = 5000;
const GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const SIGN_IN_REQUIRED: &str = "활성 SSO 업무 계정이 필요합니다.";

const TOKEN_FIELDS: &[Field] = &[
    Field("grant_type", Ty::Literal(GRANT), false),
    Field("device_code", Ty::Str, false),
    Field("client_id", Ty::Str, false),
];

struct Record {
    id: String,
    device_code: String,
    user_code: String,
    user_id: Option<String>,
    expires_at: DbTime,
    status: String,
    last_polled_at: Option<DbTime>,
    polling_interval: Option<i32>,
    client_id: Option<String>,
    scope: Option<String>,
}

fn millis(time: DbTime) -> i128 {
    time.0.unix_timestamp_nanos() / 1_000_000
}

fn now() -> time::OffsetDateTime {
    session::now()
}

async fn find_exact(ctx: &Ctx, user_code: &str) -> Result<Option<Record>, Reply> {
    let record = sqlx::query_as!(
        Record,
        r#"SELECT id, device_code, user_code, user_id, expires_at AS "expires_at: DbTime", status,
                  last_polled_at AS "last_polled_at: DbTime", polling_interval, client_id, scope
           FROM device_code WHERE user_code = $1 LIMIT 1"#,
        user_code
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    Ok(record.filter(|r| r.user_code == user_code))
}

/// `findDeviceCodeByUserCode`: 정확히 일치하지 않으면 기본 문자 집합 코드만 정규화해 다시 찾는다.
async fn find_by_user_code(ctx: &Ctx, user_code: &str) -> Result<Option<Record>, Reply> {
    if let Some(record) = find_exact(ctx, user_code).await? {
        return Ok(Some(record));
    }
    let normalized: String = user_code
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .collect::<String>()
        .to_uppercase();
    let in_charset = !normalized.is_empty() && normalized.bytes().all(|b| CHARSET.contains(&b));
    if normalized == user_code || !in_charset {
        return Ok(None);
    }
    find_exact(ctx, &normalized).await
}

/// 엔드포인트 안의 `getSessionFromCtx`. 프로젝트 훅이 먼저 같은 조회로 갱신을 끝냈다.
async fn current_session(ctx: &Ctx) -> Result<Option<SessionRow>, Reply> {
    session::resolve(&ctx.pool, &ctx.headers, &ctx.cfg, RefreshMode::Internal)
        .await
        .map(|resolved| resolved.session)
        .map_err(|_| Reply::empty(StatusCode::INTERNAL_SERVER_ERROR))
}

enum Reviewer {
    Ready,
    SignIn,
    Forbidden,
}

/// 프로젝트 `getDesktopReviewer`: 데스크톱이 아닌 브라우저 세션과 `local-oidc` 계정, 활성 업무 계정.
async fn reviewer(ctx: &Ctx) -> Result<Reviewer, Reply> {
    if !ctx.has_header("cookie") || ctx.has_header("authorization") {
        return Ok(Reviewer::SignIn);
    }
    let Some(browser) = current_session(ctx).await? else {
        return Ok(Reviewer::SignIn);
    };
    let linked = sqlx::query_scalar!(
        "SELECT a.account_id FROM account a JOIN session s ON s.user_id = a.user_id
         WHERE a.user_id = $1 AND s.id = $2 AND s.desktop_authorized = false
           AND a.provider_id = 'local-oidc'
         LIMIT 1",
        browser.user_id,
        browser.id
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    if linked.is_none() {
        return Ok(Reviewer::SignIn);
    }
    // resolveRequestContext: 첫 업무 계정 연결(비밀번호 또는 OIDC)과 app_users 행.
    let account = sqlx::query!(
        r#"SELECT a.provider_id, a.account_id, u.username
           FROM account a JOIN "user" u ON u.id = a.user_id
           WHERE a.user_id = $1 AND a.provider_id IN ('local-oidc', 'credential')
           ORDER BY a.created_at, a.id
           LIMIT 1"#,
        browser.user_id
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(account) = account else {
        return Ok(Reviewer::Forbidden);
    };
    let (issuer, subject) = if account.provider_id == "credential" {
        (
            "local-password".to_owned(),
            account.username.unwrap_or_default(),
        )
    } else {
        (ctx.cfg.oidc_issuer.clone(), account.account_id)
    };
    if subject.is_empty() {
        return Ok(Reviewer::Forbidden);
    }
    let row = sqlx::query!(
        "SELECT active, data_scope FROM app_users WHERE issuer = $1 AND subject = $2 LIMIT 1",
        issuer,
        subject
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let ready = row.is_some_and(|row| {
        row.active != 0 && ["ALL", "ORG", "SELF"].contains(&row.data_scope.as_str())
    });
    Ok(if ready {
        Reviewer::Ready
    } else {
        Reviewer::Forbidden
    })
}

/// 프로젝트 before 훅의 `/device`, `/device/approve`, `/device/deny` 검사.
async fn review_hook(ctx: &Ctx, needs_origin: bool) -> Result<(), Reply> {
    let review = ctx.header("x-ax-desktop-review").as_deref() == Some("1");
    let origin_ok =
        !needs_origin || ctx.header("origin").as_deref() == Some(ctx.cfg.app_origin.as_str());
    if !review || !origin_ok {
        return Err(Reply::message(
            StatusCode::FORBIDDEN,
            "브라우저 기기 연결 화면에서 확인하세요.",
        ));
    }
    match reviewer(ctx).await? {
        Reviewer::Ready => Ok(()),
        Reviewer::SignIn => Err(Reply::message(StatusCode::UNAUTHORIZED, SIGN_IN_REQUIRED)),
        Reviewer::Forbidden => Err(Reply::message(StatusCode::FORBIDDEN, SIGN_IN_REQUIRED)),
    }
}

fn invalid_request(description: &str) -> Reply {
    Reply::oauth(StatusCode::BAD_REQUEST, "invalid_request", description)
}

/// `POST /device/code`.
pub(super) async fn code(ctx: &Ctx) -> Outcome {
    if ctx.body_field("user_id").is_some() || ctx.body_field("scope").is_some() {
        return Err(Reply::message(
            StatusCode::BAD_REQUEST,
            "지원하지 않는 기기 연결 요청입니다.",
        ));
    }
    let fields = [
        Field("client_id", Ty::Str, false),
        Field("user_id", Ty::Str, true),
        Field("scope", Ty::Str, true),
    ];
    check_object("body", ctx.body.as_ref(), &fields, false).map_err(|m| invalid_request(&m))?;
    issue_code(ctx)
        .await
        .map_err(Reply::no_store)
        .map(Reply::no_store)
}

async fn issue_code(ctx: &Ctx) -> Outcome {
    let mut client_id = ctx
        .body_str("client_id")
        .filter(|c| !c.is_empty())
        .map(str::to_owned);
    let content_type = ctx
        .header("content-type")
        .unwrap_or_default()
        .to_lowercase();
    if content_type.contains("application/x-www-form-urlencoded") {
        let values: Vec<String> = url::form_urlencoded::parse(&ctx.raw_body)
            .filter(|(k, v)| k == "client_id" && !v.is_empty())
            .map(|(_, v)| v.into_owned())
            .collect();
        if values.len() > 1 {
            return Err(invalid_request("client_id must not be repeated"));
        }
        client_id = values.into_iter().next();
    }
    let Some(client_id) = client_id else {
        return Err(invalid_request("client_id is required"));
    };
    if client_id != CLIENT_ID {
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "invalid_client",
            "Invalid client ID",
        ));
    }
    let now = now();
    sqlx::query!(
        "DELETE FROM device_code WHERE expires_at <= $1",
        DbTime(now) as _
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let expires_at = now + Duration::milliseconds(EXPIRES_IN_MS);
    for _ in 0..3 {
        let device_code: String = rand::rng()
            .sample_iter(&Alphanumeric)
            .take(40)
            .map(char::from)
            .collect();
        let user_code: String = {
            let mut rng = rand::rng();
            (0..8)
                .map(|_| char::from(CHARSET[usize::from(rng.random::<u8>()) % CHARSET.len()]))
                .collect()
        };
        let inserted = sqlx::query!(
            "INSERT INTO device_code (id, device_code, user_code, user_id, expires_at, status,
                                      polling_interval, client_id, scope)
             VALUES ($1, $2, $3, NULL, $4, 'pending', $5, $6, NULL)
             ON CONFLICT DO NOTHING",
            session::random_id(),
            device_code,
            user_code,
            DbTime(expires_at) as _,
            INTERVAL_MS,
            client_id,
        )
        .execute(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?;
        if inserted.rows_affected() == 0 {
            continue;
        }
        let verification_uri = format!("{}/desktop-link", ctx.cfg.app_origin.trim_end_matches('/'));
        #[derive(Serialize)]
        struct Body<'a> {
            device_code: &'a str,
            user_code: &'a str,
            verification_uri: &'a str,
            verification_uri_complete: String,
            expires_in: i64,
            interval: i32,
        }
        return Ok(Reply::json(
            StatusCode::OK,
            &Body {
                device_code: &device_code,
                user_code: &user_code,
                verification_uri: &verification_uri,
                verification_uri_complete: format!("{verification_uri}?user_code={user_code}"),
                expires_in: EXPIRES_IN_MS / 1000,
                interval: INTERVAL_MS / 1000,
            },
        ));
    }
    Err(Reply::oauth(
        StatusCode::INTERNAL_SERVER_ERROR,
        "server_error",
        "Failed to generate a unique device code",
    ))
}

/// `GET /device`.
pub(super) async fn verify(ctx: &Ctx) -> Outcome {
    review_hook(ctx, false).await?;
    let query = Value::Object(ctx.query.clone());
    check_object(
        "query",
        Some(&query),
        &[Field("user_code", Ty::Str, false)],
        false,
    )
    .map_err(|m| validation_error(&m))?;
    let user_code = ctx.query_str("user_code").unwrap_or_default();
    let Some(mut record) = find_by_user_code(ctx, user_code).await? else {
        return Err(invalid_request("Invalid user code"));
    };
    if record.expires_at.0 < now() {
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "expired_token",
            "User code has expired",
        ));
    }
    let session = current_session(ctx).await?;
    if let Some(session) = &session
        && record.user_id.is_none()
        && record.status == "pending"
    {
        let claimed = sqlx::query!(
            "UPDATE device_code SET user_id = $2
             WHERE id = $1 AND status = 'pending' AND user_id IS NULL",
            record.id,
            session.user_id
        )
        .execute(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?;
        if claimed.rows_affected() > 0 {
            record.user_id = Some(session.user_id.clone());
        }
    }
    let owner = session
        .as_ref()
        .is_some_and(|s| record.user_id.as_deref() == Some(s.user_id.as_str()));
    #[derive(Serialize)]
    struct Body<'a> {
        user_code: &'a str,
        status: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        client_id: Option<Option<&'a str>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        scope: Option<Option<&'a str>>,
    }
    Ok(Reply::json(
        StatusCode::OK,
        &Body {
            user_code,
            status: &record.status,
            client_id: owner.then_some(record.client_id.as_deref()),
            scope: owner.then_some(record.scope.as_deref()),
        },
    ))
}

/// `POST /device/approve`(`approve`), `POST /device/deny`.
pub(super) async fn decide(ctx: &Ctx, approve: bool) -> Outcome {
    review_hook(ctx, true).await?;
    check_body(ctx, &[Field("userCode", Ty::Str, false)], false)?;
    let Some(session) = current_session(ctx).await? else {
        return Err(Reply::oauth(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "Authentication required",
        ));
    };
    let user_code = ctx.body_str("userCode").unwrap_or_default();
    let Some(record) = find_by_user_code(ctx, user_code).await? else {
        return Err(invalid_request("Invalid user code"));
    };
    if record.expires_at.0 < now() {
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "expired_token",
            "User code has expired",
        ));
    }
    if record.status != "pending" {
        return Err(invalid_request("Device code already processed"));
    }
    let Some(owner) = record.user_id.as_deref() else {
        return Err(invalid_request(
            "Device code has not been claimed by a verifying session; call `GET /device` with the `user_code` while signed in before approving or denying",
        ));
    };
    if owner != session.user_id {
        let action = if approve { "approve" } else { "deny" };
        return Err(Reply::oauth(
            StatusCode::FORBIDDEN,
            "access_denied",
            &format!("You are not authorized to {action} this device authorization"),
        ));
    }
    let status = if approve { "approved" } else { "denied" };
    sqlx::query!(
        "UPDATE device_code SET status = $2, user_id = $3 WHERE id = $1",
        record.id,
        status,
        session.user_id
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    Ok(Reply::raw_json(
        StatusCode::OK,
        r#"{"success":true}"#.to_owned(),
    ))
}

/// `POST /device/token`과 프로젝트 after 훅.
pub(super) async fn token(ctx: &Ctx) -> Outcome {
    check_body(ctx, TOKEN_FIELDS, false)?;
    let (row, reply) = redeem(ctx).await.map_err(Reply::no_store)?;
    let reply = reply.no_store();
    // after 훅: 데스크톱 세션으로 표시한다(Drizzle `$onUpdate`가 updated_at도 바꾼다).
    sqlx::query!(
        "UPDATE session SET desktop_authorized = true, updated_at = $2 WHERE id = $1",
        row.id,
        DbTime(now()) as _
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let cookie_mode = ctx.header("x-ax-device-cookie").as_deref() == Some("1")
        && ctx.header("origin").as_deref() == Some(ctx.cfg.app_origin.as_str());
    if !cookie_mode {
        return Ok(reply);
    }
    Ok(reply
        .with_cookies(ctx.session_cookies(&row.token, None))
        .replace_body(StatusCode::OK, r#"{"authorized":true}"#.to_owned()))
}

async fn redeem(ctx: &Ctx) -> Result<(SessionRow, Reply), Reply> {
    let grant =
        |description: &str| Reply::oauth(StatusCode::BAD_REQUEST, "invalid_grant", description);
    let device_code = ctx.body_str("device_code").unwrap_or_default();
    let client_id = ctx.body_str("client_id").unwrap_or_default();
    if client_id != CLIENT_ID {
        return Err(grant("Invalid client ID"));
    }
    let record = sqlx::query_as!(
        Record,
        r#"SELECT id, device_code, user_code, user_id, expires_at AS "expires_at: DbTime", status,
                  last_polled_at AS "last_polled_at: DbTime", polling_interval, client_id, scope
           FROM device_code WHERE device_code = $1 LIMIT 1"#,
        device_code
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(record) = record.filter(|r| r.device_code == device_code) else {
        return Err(grant("Invalid device code"));
    };
    if record
        .client_id
        .as_deref()
        .is_some_and(|c| !c.is_empty() && c != client_id)
    {
        return Err(grant("Client ID mismatch"));
    }
    let now = now();
    if let (Some(last), Some(interval)) = (record.last_polled_at, record.polling_interval)
        && interval != 0
        && millis(DbTime(now)) - millis(last) < i128::from(interval)
    {
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "slow_down",
            "Polling too frequently",
        ));
    }
    sqlx::query!(
        "UPDATE device_code SET last_polled_at = $2 WHERE id = $1",
        record.id,
        DbTime(now) as _
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let delete =
        || sqlx::query!("DELETE FROM device_code WHERE id = $1", record.id).execute(&ctx.pool);
    if record.expires_at.0 < now {
        delete().await.map_err(|error| db_failed(&error))?;
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "expired_token",
            "Device code has expired",
        ));
    }
    if record.status == "pending" {
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "authorization_pending",
            "Authorization pending",
        ));
    }
    if record.status == "denied" {
        delete().await.map_err(|error| db_failed(&error))?;
        return Err(Reply::oauth(
            StatusCode::BAD_REQUEST,
            "access_denied",
            "Access denied",
        ));
    }
    let server_error = |description: &str| {
        Reply::oauth(
            StatusCode::INTERNAL_SERVER_ERROR,
            "server_error",
            description,
        )
    };
    let Some(user_id) = record
        .user_id
        .as_deref()
        .filter(|_| record.status == "approved")
    else {
        return Err(server_error("Invalid device code status"));
    };
    if super::user_by_id(&ctx.pool, user_id).await?.is_none() {
        return Err(server_error("User not found"));
    }
    let claimed = sqlx::query_scalar!(
        "DELETE FROM device_code WHERE id = $1 AND client_id = $2 AND status = 'approved'
         RETURNING user_id",
        record.id,
        client_id
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(Some(user_id)) = claimed else {
        return Err(grant("Invalid device code"));
    };
    let row = create_session(ctx, &user_id, true).await?;
    let expires_in = (millis(row.expires_at) - millis(DbTime(session::now()))).div_euclid(1000);
    #[derive(Serialize)]
    struct Body<'a> {
        access_token: &'a str,
        token_type: &'a str,
        expires_in: i128,
        scope: &'a str,
    }
    let reply = Reply::json(
        StatusCode::OK,
        &Body {
            access_token: &row.token,
            token_type: "Bearer",
            expires_in,
            scope: record.scope.as_deref().unwrap_or_default(),
        },
    );
    Ok((row, reply))
}

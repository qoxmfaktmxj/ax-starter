//! `GET|POST /api/auth/callback/:id`(Better Auth 1.7.7 `api/routes/callback.mjs`, `oauth2/state.mjs`
//! `parseState`, `state.mjs` `parseGenericState`, `oauth2/link-account.mjs` `handleOAuthUserInfo`).
//!
//! 모든 결과는 302다. state를 읽은 뒤의 오류 리다이렉트에도 state 쿠키 삭제가 먼저 붙는다.

use axum::http::StatusCode;
use serde_json::{Map, Value};
use sha2::{Digest as _, Sha256};
use time::Duration;
use url::Url;

use super::{
    Ctx, Field, Outcome, Reply, Ty, check_object, create_session, db_failed, oidc,
    oidc::ExchangeError, validation_error,
};
use crate::{cookie::SetCookie, session};
use ax_kernel::time::DbTime;

const FIELDS: &[Field] = &[
    Field("code", Ty::Str, true),
    Field("error", Ty::Str, true),
    Field("device_id", Ty::Str, true),
    Field("error_description", Ty::Str, true),
    Field("state", Ty::Str, true),
    Field("user", Ty::Str, true),
    Field("iss", Ty::Str, true),
];

/// `appendQueryParams`: 상대 경로는 상대 경로로 두고, 기존 query 뒤에 `&`로 잇는다.
fn append_query(input: &str, params: &[(&str, &str)]) -> Option<String> {
    let relative = input.starts_with('/');
    if input.starts_with("//") || input.starts_with("/\\") {
        return None;
    }
    let reference = Url::parse("https://better-auth.invalid").ok()?;
    let mut parsed = if relative {
        reference.join(input).ok()?
    } else {
        Url::parse(input).ok()?
    };
    if relative && parsed.origin() != reference.origin() {
        return None;
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter())
        .finish();
    if query.is_empty() {
        return Some(input.to_owned());
    }
    let search = match parsed.query().filter(|q| !q.is_empty()) {
        Some(existing) if existing.ends_with('&') => format!("{existing}{query}"),
        Some(existing) => format!("{existing}&{query}"),
        None => query,
    };
    parsed.set_query(Some(&search));
    let href = parsed.to_string();
    if relative {
        Some(href[parsed.origin().ascii_serialization().len()..].to_owned())
    } else {
        Some(href)
    }
}

/// 오류 리다이렉트. 주소를 만들 수 없으면(잘못된 errorURL) better-call처럼 빈 500이다.
fn redirect_error(base: &str, error: &str, description: Option<&str>) -> Reply {
    let mut params = vec![("error", error)];
    if let Some(description) = description.filter(|d| !d.is_empty()) {
        params.push(("error_description", description));
    }
    append_query(base, &params).map_or_else(
        || Reply::empty(StatusCode::INTERNAL_SERVER_ERROR),
        |location| Reply::redirect(&location),
    )
}

/// `stateDataSchema`로 읽은 state.
struct StateData {
    callback_url: String,
    code_verifier: String,
    error_url: Option<String>,
    new_user_url: Option<String>,
    expires_at: f64,
    oauth_state: Option<String>,
    id_token_nonce: Option<String>,
}

fn parse_state_value(raw: &str) -> Option<StateData> {
    let value: Map<String, Value> = serde_json::from_str(raw).ok()?;
    let opt = |key: &str| -> Result<Option<String>, ()> {
        match value.get(key) {
            None => Ok(None),
            Some(Value::String(s)) => Ok(Some(s.clone())),
            Some(_) => Err(()),
        }
    };
    if let Some(sign_up) = value.get("requestSignUp")
        && !sign_up.is_boolean()
    {
        return None;
    }
    if value.get("link").is_some() {
        // 계정 연결은 쓰지 않는다. 이 값이 있으면 Better Auth와 다르게 처리하지 않고 거부한다.
        return None;
    }
    Some(StateData {
        callback_url: value.get("callbackURL")?.as_str()?.to_owned(),
        code_verifier: value.get("codeVerifier")?.as_str()?.to_owned(),
        // `parsedData.errorURL || errorURL`: 빈 문자열이면 기본 오류 주소를 쓴다.
        error_url: opt("errorURL").ok()?.filter(|url| !url.is_empty()),
        new_user_url: opt("newUserURL").ok()?,
        expires_at: value.get("expiresAt")?.as_f64()?,
        oauth_state: opt("oauthState").ok()?,
        id_token_nonce: opt("idTokenNonce").ok()?,
    })
}

pub(super) async fn handle(ctx: &Ctx) -> Outcome {
    check_object("body", ctx.body.as_ref(), FIELDS, true).map_err(|m| validation_error(&m))?;
    let query = Value::Object(ctx.query.clone());
    check_object("query", Some(&query), FIELDS, true).map_err(|m| validation_error(&m))?;
    let id = ctx.path.trim_start_matches("/callback/");
    if ctx.method == axum::http::Method::POST {
        return Err(post_redirect(ctx, id));
    }
    let default_error = format!("{}/error", ctx.base_url());
    let param = |name: &str| ctx.query_str(name).map(str::to_owned);
    let Some(state) = param("state").filter(|s| !s.is_empty()) else {
        return Err(redirect_error(&default_error, "state_not_found", None));
    };
    let mut jar: Vec<SetCookie> = Vec::new();
    let data = match parse_state(ctx, &state, &mut jar).await {
        Ok(data) => data,
        Err(reply) => return Err(reply.after_cookies(jar)),
    };
    let error_url = data.error_url.clone().unwrap_or(default_error);
    let fail =
        |error: &str, description: Option<&str>| redirect_error(&error_url, error, description);
    let result = finish(ctx, id, &data, &fail).await;
    match result {
        Ok(reply) | Err(reply) => Err(reply.after_cookies(jar)),
    }
}

/// POST 콜백은 body와 query를 합쳐(query 우선) GET 주소로 보낸다.
fn post_redirect(ctx: &Ctx, id: &str) -> Reply {
    let mut params = Vec::new();
    for Field(name, ..) in FIELDS {
        let value = ctx
            .query
            .get(*name)
            .or_else(|| ctx.body_field(name))
            .and_then(Value::as_str);
        if let Some(value) = value {
            params.push((*name, value));
        }
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter())
        .finish();
    Reply::redirect(&format!("{}/callback/{id}?{query}", ctx.base_url()))
}

async fn parse_state(ctx: &Ctx, state: &str, jar: &mut Vec<SetCookie>) -> Result<StateData, Reply> {
    let default_error = format!("{}/error", ctx.base_url());
    let identifier = format!("auth-state:{state}");
    let stored = sqlx::query_scalar!(
        "SELECT value FROM verification WHERE identifier = $1 ORDER BY created_at DESC LIMIT 1",
        identifier
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let now = session::now();
    sqlx::query!(
        "DELETE FROM verification WHERE expires_at < $1",
        DbTime(now) as _
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(stored) = stored else {
        return Err(redirect_error(&default_error, "state_mismatch", None));
    };
    let Some(data) = parse_state_value(&stored) else {
        return Err(redirect_error(
            &default_error,
            "internal_server_error",
            None,
        ));
    };
    let mismatch = |data: &StateData| {
        redirect_error(
            data.error_url.as_deref().unwrap_or(&default_error),
            "state_mismatch",
            None,
        )
    };
    if data.oauth_state.as_deref().is_some_and(|s| s != state) {
        return Err(mismatch(&data));
    }
    if ctx.signed_cookie("state").as_deref() != Some(state) {
        return Err(mismatch(&data));
    }
    super::expire(jar, ctx.expired("state"));
    sqlx::query!("DELETE FROM verification WHERE identifier = $1", identifier)
        .execute(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?;
    let now_ms = (now.unix_timestamp_nanos() / 1_000_000) as f64;
    if data.expires_at < now_ms {
        return Err(mismatch(&data));
    }
    Ok(data)
}

async fn finish(
    ctx: &Ctx,
    id: &str,
    data: &StateData,
    fail: &(dyn Fn(&str, Option<&str>) -> Reply + Sync),
) -> Outcome {
    let param = |name: &str| ctx.query_str(name).filter(|v| !v.is_empty());
    if let Some(error) = param("error") {
        return Err(fail(error, param("error_description")));
    }
    let Some(code) = param("code") else {
        return Err(fail("no_code", None));
    };
    let provider = if id == oidc::PROVIDER_ID {
        oidc::provider(&ctx.cfg).await
    } else {
        None
    };
    let Some(provider) = provider else {
        return Err(fail("oauth_provider_not_found", None));
    };
    if param("iss").is_some_and(|iss| iss != provider.issuer()) {
        return Err(fail("issuer_mismatch", None));
    }
    let Some(nonce) = data.id_token_nonce.as_deref() else {
        return Err(fail("nonce_binding_missing", None));
    };
    let redirect_uri = format!("{}/callback/{}", ctx.base_url(), oidc::PROVIDER_ID);
    let (tokens, claims) = match provider
        .exchange(code, &data.code_verifier, &redirect_uri, nonce)
        .await
    {
        Ok(result) => result,
        Err(ExchangeError::Exchange) => return Err(fail("invalid_code", None)),
        Err(ExchangeError::UserInfo) => return Err(fail("unable_to_get_user_info", None)),
    };
    let profile = match claims {
        Some(profile) => Some(profile),
        None => provider.user_info(&tokens.access_token).await,
    };
    let Some(profile) = profile.filter(|p| !p.sub.is_empty()) else {
        return Err(fail("unable_to_get_user_info", None));
    };
    if data.callback_url.is_empty() {
        return Err(fail("no_callback_url", None));
    }
    let digest = hex::encode(Sha256::digest(profile.sub.as_bytes()));
    let email = format!("fixture-{}@example.invalid", &digest[..24]);
    let now = session::now();
    let access_expires = tokens
        .expires_in
        .and_then(|d| Duration::try_from(d).ok())
        .map(|d| DbTime(now + d));
    let owner = sqlx::query!(
        r#"SELECT a.id, u.id AS "user_id?" FROM account a LEFT JOIN "user" u ON u.id = a.user_id
           WHERE a.provider_id = 'local-oidc' AND a.account_id = $1 LIMIT 2"#,
        profile.sub
    )
    .fetch_all(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    if owner.len() > 1 {
        return Err(Reply::empty(StatusCode::INTERNAL_SERVER_ERROR));
    }
    let (user_id, is_register) = match owner.first() {
        Some(row) => {
            let Some(user_id) = row.user_id.clone() else {
                return Err(fail("unable_to_link_account", None));
            };
            sqlx::query!(
                "UPDATE account SET
                   id_token = COALESCE($2, id_token),
                   access_token = $3,
                   refresh_token = COALESCE($4, refresh_token),
                   access_token_expires_at = COALESCE($5, access_token_expires_at),
                   updated_at = $6
                 WHERE id = $1",
                row.id,
                tokens.id_token,
                tokens.access_token,
                tokens.refresh_token,
                access_expires as _,
                DbTime(now) as _,
            )
            .execute(&ctx.pool)
            .await
            .map_err(|error| db_failed(&error))?;
            (user_id, false)
        }
        None => {
            let existing =
                sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE email = $1 LIMIT 1"#, email)
                    .fetch_optional(&ctx.pool)
                    .await
                    .map_err(|error| db_failed(&error))?;
            if existing.is_some() {
                return Err(fail("account_not_linked", None));
            }
            let user_id = session::random_id();
            let mut tx = ax_kernel::db::begin(&ctx.pool)
                .await
                .map_err(|error| db_failed(&error))?;
            sqlx::query!(
                r#"INSERT INTO "user" (id, name, email, email_verified, image, created_at, updated_at)
                   VALUES ($1, $2, $3, false, $4, $5, $5)"#,
                user_id,
                profile.sub,
                email,
                profile.picture,
                DbTime(now) as _,
            )
            .execute(&mut *tx)
            .await
            .map_err(|_| fail("unable_to_create_user", None))?;
            sqlx::query!(
                "INSERT INTO account (id, account_id, provider_id, user_id, access_token, refresh_token,
                                      id_token, access_token_expires_at, scope, created_at, updated_at)
                 VALUES ($1, $2, 'local-oidc', $3, $4, $5, $6, $7, $8, $9, $9)",
                session::random_id(),
                profile.sub,
                user_id,
                tokens.access_token,
                tokens.refresh_token,
                tokens.id_token,
                access_expires as _,
                tokens.scopes.join(","),
                DbTime(now) as _,
            )
            .execute(&mut *tx)
            .await
            .map_err(|_| fail("unable_to_create_user", None))?;
            tx.commit()
                .await
                .map_err(|_| fail("unable_to_create_user", None))?;
            (user_id, true)
        }
    };
    let row = create_session(ctx, &user_id, true).await?;
    let target = if is_register {
        data.new_user_url
            .as_deref()
            .filter(|u| !u.is_empty())
            .unwrap_or(&data.callback_url)
    } else {
        &data.callback_url
    };
    Ok(Reply::redirect(target).with_cookies(ctx.session_cookies(&row.token, None)))
}

#[cfg(test)]
mod tests {
    use super::append_query;

    #[test]
    fn append_query_matches_better_auth() {
        assert_eq!(
            append_query(
                "http://portal:8080/api/auth/error",
                &[("error", "state_mismatch")]
            )
            .as_deref(),
            Some("http://portal:8080/api/auth/error?error=state_mismatch")
        );
        assert_eq!(
            append_query("/login?x=1", &[("error", "a b")]).as_deref(),
            Some("/login?x=1&error=a+b")
        );
        assert_eq!(
            append_query("/login?x=1&", &[("error", "e")]).as_deref(),
            Some("/login?x=1&error=e")
        );
        assert_eq!(append_query("//evil", &[("error", "e")]), None);
    }
}

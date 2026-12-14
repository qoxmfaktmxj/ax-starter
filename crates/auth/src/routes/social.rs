//! `POST /api/auth/sign-in/social`(Better Auth 1.7.7 `api/routes/sign-in.mjs` `signInSocial`,
//! `oauth2/state.mjs` `generateState`, `state.mjs` `generateGenericState`,
//! `@better-auth/core` `createAuthorizationURL`).
//!
//! state는 DB(`verification`, 10분)와 서명 쿠키(`better-auth.state`, 5분)에 둔다.

use axum::http::{StatusCode, header};
use rand::Rng as _;
use serde::Serialize;
use serde_json::Value;
use time::Duration;

use super::{
    Ctx, Field, Outcome, Reply, Ty, check_body, db_failed,
    oidc::{self, Provider},
    truthy,
};
use crate::{
    cookie::{self, Attrs, SetCookie},
    session,
};
use ax_kernel::time::DbTime;

const FIELDS: &[Field] = &[
    Field("callbackURL", Ty::Str, true),
    Field("newUserCallbackURL", Ty::Str, true),
    Field("errorCallbackURL", Ty::Str, true),
    Field("provider", Ty::StrUnion, false),
    Field("disableRedirect", Ty::Bool, true),
    Field("idToken", Ty::IdToken, true),
    Field("scopes", Ty::StrArray, true),
    Field("requestSignUp", Ty::Bool, true),
    Field("loginHint", Ty::Str, true),
    Field("additionalParams", Ty::AuthParams, true),
    Field("additionalData", Ty::AnyRecord, true),
];

const STATE_MAX_AGE: i64 = 300;
const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-_";

/// Better Auth `generateRandomString`(a-z, 0-9, A-Z, `-`, `_`).
pub(super) fn random_string(length: usize) -> String {
    let mut rng = rand::rng();
    (0..length)
        .map(|_| char::from(ALPHABET[rng.random_range(0..ALPHABET.len())]))
        .collect()
}

/// `JSON.stringify` 순서를 지키는 객체 직렬화. 값이 없는(undefined) 키는 뺀다.
pub(super) fn ordered_json(entries: &[(String, Value)]) -> String {
    let body = entries
        .iter()
        .map(|(key, value)| {
            format!(
                "{}:{}",
                Value::String(key.clone()),
                serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned())
            )
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("{{{body}}}")
}

/// URLSearchParams `set`: 같은 이름의 첫 항목을 바꾸고 나머지는 지운다. 없으면 끝에 붙인다.
pub(super) fn set_param(params: &mut Vec<(String, String)>, key: &str, value: &str) {
    match params.iter().position(|(k, _)| k == key) {
        Some(first) => {
            params[first].1 = value.to_owned();
            let mut index = 0;
            params.retain(|(k, _)| {
                index += 1;
                index - 1 == first || k != key
            });
        }
        None => params.push((key.to_owned(), value.to_owned())),
    }
}

pub(super) async fn sign_in(ctx: &Ctx) -> Outcome {
    check_body(ctx, FIELDS, false)?;
    let not_found = || {
        Reply::code(
            StatusCode::NOT_FOUND,
            "PROVIDER_NOT_FOUND",
            "Provider not found",
        )
    };
    if ctx.body_str("provider") != Some(oidc::PROVIDER_ID) {
        return Err(not_found());
    }
    let Some(provider) = oidc::provider(&ctx.cfg).await else {
        return Err(not_found());
    };
    if truthy(ctx.body_field("idToken")) {
        // 클라이언트 id_token 로그인은 쓰지 않는다. 의도된 차이: 검증하지 않고 거부한다.
        return Err(Reply::code(
            StatusCode::UNAUTHORIZED,
            "INVALID_TOKEN",
            "Invalid token",
        ));
    }
    let nonce = random_string(32);
    let verifier = random_string(128);
    let callback = ctx
        .body_str("callbackURL")
        .filter(|c| !c.is_empty())
        .unwrap_or(&ctx.cfg.app_origin)
        .to_owned();
    let state = random_string(32);
    let now = session::now();
    let mut data: Vec<(String, Value)> = Vec::new();
    if let Some(Value::Object(extra)) = ctx.body_field("additionalData") {
        for (key, value) in extra {
            data.push((key.clone(), value.clone()));
        }
    }
    // generateState는 additionalData를 펼친 뒤 아래 키를 직접 쓴다. 값이 undefined인 키는
    // JSON.stringify가 빼므로 additionalData가 넣은 같은 이름의 값도 남지 않는다.
    let mut put = |key: &str, value: Option<Value>| {
        let position = data.iter().position(|(k, _)| k == key);
        match (position, value) {
            (Some(at), Some(value)) => data[at].1 = value,
            (None, Some(value)) => data.push((key.to_owned(), value)),
            (Some(at), None) => {
                data.remove(at);
            }
            (None, None) => {}
        }
    };
    put("callbackURL", Some(Value::String(callback)));
    put("codeVerifier", Some(Value::String(verifier.clone())));
    put("errorURL", ctx.body_field("errorCallbackURL").cloned());
    put("newUserURL", ctx.body_field("newUserCallbackURL").cloned());
    put("link", None);
    put("serverContext", None);
    let expires_ms = (now + Duration::minutes(10)).unix_timestamp_nanos() / 1_000_000;
    put(
        "expiresAt",
        Some(Value::from(i64::try_from(expires_ms).unwrap_or(i64::MAX))),
    );
    put("requestSignUp", ctx.body_field("requestSignUp").cloned());
    put("idTokenNonce", Some(Value::String(nonce.clone())));
    put("oauthState", Some(Value::String(state.clone())));
    let identifier = format!("auth-state:{state}");
    sqlx::query!(
        "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)",
        session::random_id(),
        identifier,
        ordered_json(&data),
        DbTime(now + Duration::minutes(10)) as _,
        DbTime(now) as _,
    )
    .execute(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;

    let url = authorization_url(ctx, &provider, &state, &verifier, &nonce)?;
    let state_cookie = SetCookie {
        name: ctx.cookie_name("state"),
        value: cookie::sign(&state, &ctx.cfg.signing_secret),
        attrs: Attrs::better_auth(Some(STATE_MAX_AGE), ctx.secure()),
    };
    let redirect = ctx.body_field("disableRedirect").and_then(Value::as_bool) != Some(true);
    #[derive(Serialize)]
    struct Body<'a> {
        url: &'a str,
        redirect: bool,
    }
    let reply = Reply::json(
        StatusCode::OK,
        &Body {
            url: &url,
            redirect,
        },
    )
    .with_cookies([state_cookie]);
    Ok(if redirect {
        reply.with_header(header::LOCATION, &url)
    } else {
        reply
    })
}

fn authorization_url(
    ctx: &Ctx,
    provider: &Provider,
    state: &str,
    verifier: &str,
    nonce: &str,
) -> Result<String, Reply> {
    let mut url = url::Url::parse(provider.authorization_endpoint())
        .map_err(|_| Reply::empty(StatusCode::INTERNAL_SERVER_ERROR))?;
    let mut params: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let mut scopes: Vec<String> = ctx
        .body_field("scopes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    scopes.extend(oidc::SCOPES.iter().map(|s| (*s).to_owned()));
    if !scopes.iter().any(|s| s == "openid") {
        scopes.insert(0, "openid".to_owned());
    }
    let redirect_uri = format!("{}/callback/{}", ctx.base_url(), oidc::PROVIDER_ID);
    set_param(&mut params, "response_type", "code");
    set_param(&mut params, "client_id", provider.client_id());
    set_param(&mut params, "state", state);
    set_param(&mut params, "scope", &scopes.join(" "));
    set_param(&mut params, "redirect_uri", &redirect_uri);
    if let Some(hint) = ctx.body_str("loginHint").filter(|h| !h.is_empty()) {
        set_param(&mut params, "login_hint", hint);
    }
    set_param(&mut params, "nonce", nonce);
    set_param(&mut params, "code_challenge_method", "S256");
    set_param(
        &mut params,
        "code_challenge",
        &Provider::code_challenge(verifier),
    );
    if let Some(Value::Object(extra)) = ctx.body_field("additionalParams") {
        for (key, value) in extra {
            if let Some(value) = value.as_str() {
                set_param(&mut params, key, value);
            }
        }
    }
    apply_params(&mut url, &params);
    Ok(url.to_string())
}

/// URLSearchParams 직렬화(공백은 `+`)로 query를 바꾼다. 비어 있으면 `?`를 남기지 않는다.
pub(super) fn apply_params(url: &mut url::Url, params: &[(String, String)]) {
    if params.is_empty() {
        url.set_query(None);
        return;
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params.iter())
        .finish();
    url.set_query(Some(&query));
}

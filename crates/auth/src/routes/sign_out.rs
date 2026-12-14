//! `POST /api/auth/sign-out`(Better Auth 1.7.7 `api/routes/sign-out.mjs`, generic-oauth `createEndSessionURL`).
//!
//! 세션을 지우고 쿠키를 만료한 뒤, 세션 사용자에게 `local-oidc` 계정이 있으면 IdP 로그아웃 URL을 준다.

use axum::http::{StatusCode, header};
use serde::Serialize;
use serde_json::Value;
use url::Url;

use super::{Ctx, Field, Outcome, Reply, Ty, check_body, oidc, social::set_param};

const FIELDS: &[Field] = &[
    Field("callbackURL", Ty::Str, true),
    Field("disableRedirect", Ty::Bool, true),
    Field("state", Ty::Str, true),
];

#[derive(Serialize)]
struct Done<'a> {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    redirect: Option<bool>,
}

pub(super) async fn handle(ctx: &Ctx) -> Outcome {
    check_body(ctx, FIELDS, true)?;
    let token = ctx.session_token();
    let mut user_id = None;
    if let Some(token) = &token {
        match sqlx::query_scalar!(
            r#"SELECT s.user_id FROM session s JOIN "user" u ON u.id = s.user_id WHERE s.token = $1"#,
            token
        )
        .fetch_optional(&ctx.pool)
        .await
        {
            Ok(found) => user_id = found,
            Err(error) => tracing::error!(%error, "sign-out session lookup failed"),
        }
        if let Err(error) = sqlx::query!("DELETE FROM session WHERE token = $1", token)
            .execute(&ctx.pool)
            .await
        {
            tracing::error!(%error, "sign-out session delete failed");
        }
    }
    let mut jar = Vec::new();
    ctx.delete_session_cookies(&mut jar);
    let logout = match user_id {
        Some(user_id) => end_session_url(ctx, &user_id).await,
        None => None,
    };
    let Some(url) = logout else {
        return Ok(Reply::json(
            StatusCode::OK,
            &Done {
                success: true,
                url: None,
                redirect: None,
            },
        )
        .with_cookies(jar));
    };
    let redirect = !super::truthy(ctx.body_field("disableRedirect"));
    let reply = Reply::json(
        StatusCode::OK,
        &Done {
            success: true,
            url: Some(&url),
            redirect: Some(redirect),
        },
    )
    .with_cookies(jar);
    Ok(if redirect {
        reply.with_header(header::LOCATION, &url)
    } else {
        reply
    })
}

/// 가장 최근에 갱신된 `local-oidc` 계정의 id_token으로 RP-initiated logout URL을 만든다.
async fn end_session_url(ctx: &Ctx, user_id: &str) -> Option<String> {
    let account = sqlx::query_scalar!(
        "SELECT id_token FROM account WHERE user_id = $1 AND provider_id = 'local-oidc'
         ORDER BY updated_at DESC LIMIT 1",
        user_id
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| tracing::error!(%error, "sign-out account lookup failed"))
    .ok()??;
    let provider = oidc::provider(&ctx.cfg).await?;
    let mut url = Url::parse(provider.end_session_endpoint()?).ok()?;
    let id_token = account.filter(|t| !t.is_empty());
    let base = Url::parse(&ctx.base_url()).ok()?;
    let callback = ctx
        .body_str("callbackURL")
        .filter(|c| !c.is_empty())
        .map(|c| base.join(c).map(|u| u.to_string()))
        .transpose()
        .ok()?;
    let mut params: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if let Some(id_token) = &id_token {
        set_param(&mut params, "id_token_hint", id_token);
    }
    if let Some(callback) = callback {
        set_param(&mut params, "post_logout_redirect_uri", &callback);
        set_param(&mut params, "client_id", provider.client_id());
        if let Some(state) = ctx
            .body_field("state")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            set_param(&mut params, "state", state);
        }
    } else if id_token.is_none() {
        set_param(&mut params, "client_id", provider.client_id());
    }
    super::social::apply_params(&mut url, &params);
    Some(url.to_string())
}

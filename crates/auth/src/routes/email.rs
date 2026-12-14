//! `POST /api/auth/sign-in/email`, `POST /api/auth/sign-up/email`
//! (Better Auth 1.7.7 `api/routes/sign-in.mjs` `signInEmail`, `sign-up.mjs`, username 플러그인 훅).
//!
//! 프로젝트는 `emailAndPassword: { enabled: true, disableSignUp: true }`이므로 가입은 항상 거부한다.

use axum::http::StatusCode;
use serde_json::Value;

use super::{
    Ctx, Field, Outcome, Reply, Ty, burn_hash, check_body, create_session, db_failed, is_email,
    password_not_too_long, sign_in_reply, user_by_id, username::username_error, validate_origin,
    verify_password,
};

const SIGN_IN: &[Field] = &[
    Field("email", Ty::Str, false),
    Field("password", Ty::Str, false),
    Field("callbackURL", Ty::Str, true),
    Field("rememberMe", Ty::Bool, true),
];

const SIGN_UP: &[Field] = &[
    Field("name", Ty::Str, false),
    Field("email", Ty::Email, false),
    Field("password", Ty::NonEmpty, false),
    Field("image", Ty::Str, true),
    Field("callbackURL", Ty::Str, true),
    Field("rememberMe", Ty::Bool, true),
];

fn invalid_credentials() -> Reply {
    Reply::code(
        StatusCode::UNAUTHORIZED,
        "INVALID_EMAIL_OR_PASSWORD",
        "Invalid email or password",
    )
}

/// `formCsrfMiddleware`: 쿠키가 있으면 Origin 검사, 없으면 Fetch Metadata가 있을 때만 검사한다.
fn form_csrf(ctx: &Ctx) -> Result<(), Reply> {
    if ctx.has_header("cookie") {
        return validate_origin(ctx, false);
    }
    let fetch = |name| ctx.header(name).filter(|v| !v.trim().is_empty());
    let (site, mode, dest) = (
        fetch("sec-fetch-site"),
        fetch("sec-fetch-mode"),
        fetch("sec-fetch-dest"),
    );
    if site.is_none() && mode.is_none() && dest.is_none() {
        return Ok(());
    }
    if site.as_deref() == Some("cross-site") && mode.as_deref() == Some("navigate") {
        return Err(Reply::code(
            StatusCode::FORBIDDEN,
            "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED",
            "Cross-site navigation login blocked. This request appears to be a CSRF attack.",
        ));
    }
    validate_origin(ctx, true)
}

pub(super) async fn sign_in(ctx: &Ctx) -> Outcome {
    check_body(ctx, SIGN_IN, false)?;
    form_csrf(ctx)?;
    let email = ctx.body_str("email").unwrap_or_default();
    let password = ctx.body_str("password").unwrap_or_default();
    if !is_email(email) {
        return Err(Reply::code(
            StatusCode::BAD_REQUEST,
            "INVALID_EMAIL",
            "Invalid email",
        ));
    }
    password_not_too_long(password)?;
    let lower = email.to_lowercase();
    let user_id = sqlx::query_scalar!(r#"SELECT id FROM "user" WHERE email = $1 LIMIT 1"#, lower)
        .fetch_optional(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?;
    let stored = match &user_id {
        Some(id) => sqlx::query_scalar!(
            r#"SELECT password FROM account
               WHERE user_id = $1 AND provider_id = 'credential' AND account_id = $1 LIMIT 1"#,
            id
        )
        .fetch_optional(&ctx.pool)
        .await
        .map_err(|error| db_failed(&error))?,
        None => None,
    };
    let (Some(user_id), Some(Some(stored))) = (user_id, stored) else {
        burn_hash(password).await;
        return Err(invalid_credentials());
    };
    if !verify_password(password, &stored).await? {
        return Err(invalid_credentials());
    }
    let Some(user) = user_by_id(&ctx.pool, &user_id).await? else {
        return Err(invalid_credentials());
    };
    let remember = ctx.body_field("rememberMe").and_then(Value::as_bool) != Some(false);
    let row = create_session(ctx, &user.id, remember).await?;
    Ok(sign_in_reply(ctx, &row, &user, remember))
}

pub(super) async fn sign_up(ctx: &Ctx) -> Outcome {
    username_hooks(ctx).await?;
    check_body(ctx, SIGN_UP, false)?;
    form_csrf(ctx)?;
    Err(Reply::code(
        StatusCode::BAD_REQUEST,
        "EMAIL_PASSWORD_SIGN_UP_DISABLED",
        "Email and password sign up is not enabled",
    ))
}

/// username 플러그인의 `/sign-up/email` before 훅. displayUsername만 있고 유효하면 username으로 쓴다.
async fn username_hooks(ctx: &Ctx) -> Result<(), Reply> {
    let Some(body) = ctx.body.as_ref() else {
        return Err(Reply::empty(StatusCode::INTERNAL_SERVER_ERROR));
    };
    if body.is_null() {
        // `ctx.body.displayUsername`가 TypeError를 던진다.
        return Err(Reply::empty(StatusCode::INTERNAL_SERVER_ERROR));
    }
    let mut username = body.get("username").cloned();
    if username.is_none()
        && let Some(display) = body.get("displayUsername").and_then(Value::as_str)
        && username_error(display).is_none()
    {
        username = Some(Value::String(display.to_owned()));
    }
    let Some(Value::String(username)) = username else {
        return Ok(());
    };
    if let Some((code, message)) = username_error(&username) {
        return Err(Reply::code(StatusCode::BAD_REQUEST, code, message));
    }
    let lower = username.to_lowercase();
    let taken = sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM "user" WHERE username = $1) AS "taken!""#,
        lower
    )
    .fetch_one(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    if taken {
        return Err(Reply::code(
            StatusCode::BAD_REQUEST,
            "USERNAME_IS_ALREADY_TAKEN",
            "Username is already taken. Please try another.",
        ));
    }
    Ok(())
}

//! `POST /api/auth/sign-in/username`(Better Auth 1.7.7 `plugins/username/index.mjs` `signInUsername`).
//!
//! 프로젝트는 `usernameValidator: /^[a-z0-9._-]{3,30}$/`를 쓰고 정규화(소문자)는 검사 뒤에 한다.

use axum::http::StatusCode;

use super::{
    Ctx, Field, Outcome, Reply, Ty, burn_hash, check_body, create_session, db_failed, js_len,
    password_not_too_long, sign_in_reply, user_by_id, verify_password,
};

const FIELDS: &[Field] = &[
    Field("username", Ty::Str, false),
    Field("password", Ty::Str, false),
    Field("rememberMe", Ty::Bool, true),
    Field("callbackURL", Ty::Str, true),
];

fn invalid_credentials() -> Reply {
    Reply::code(
        StatusCode::UNAUTHORIZED,
        "INVALID_USERNAME_OR_PASSWORD",
        "Invalid username or password",
    )
}

fn unprocessable(code: &str, message: &str) -> Reply {
    Reply::code(StatusCode::UNPROCESSABLE_ENTITY, code, message)
}

/// 프로젝트 `usernameValidator`.
pub(super) fn valid_username(value: &str) -> bool {
    (3..=30).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
}

/// username 플러그인 `validateUsernameValue`: 길이(3~30, UTF-16), 검사기 순서로 오류 코드를 고른다.
pub(super) fn username_error(value: &str) -> Option<(&'static str, &'static str)> {
    if js_len(value) < 3 {
        return Some(("USERNAME_TOO_SHORT", "Username is too short"));
    }
    if js_len(value) > 30 {
        return Some(("USERNAME_TOO_LONG", "Username is too long"));
    }
    if !valid_username(value) {
        return Some(("INVALID_USERNAME", "Username is invalid"));
    }
    None
}

pub(super) async fn sign_in(ctx: &Ctx) -> Outcome {
    check_body(ctx, FIELDS, false)?;
    let username = ctx.body_str("username").unwrap_or_default();
    let password = ctx.body_str("password").unwrap_or_default();
    if username.is_empty() || password.is_empty() {
        return Err(invalid_credentials());
    }
    if let Some((code, message)) = username_error(username) {
        return Err(unprocessable(code, message));
    }
    password_not_too_long(password)?;
    let normalized = username.to_lowercase();
    let user_id = sqlx::query_scalar!(
        r#"SELECT id FROM "user" WHERE username = $1 LIMIT 1"#,
        normalized
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(user_id) = user_id else {
        burn_hash(password).await;
        return Err(invalid_credentials());
    };
    // findCredentialAccount: providerId credential, accountId = userId.
    let stored = sqlx::query_scalar!(
        r#"SELECT password FROM account
           WHERE user_id = $1 AND provider_id = 'credential' AND account_id = $1 LIMIT 1"#,
        user_id
    )
    .fetch_optional(&ctx.pool)
    .await
    .map_err(|error| db_failed(&error))?;
    let Some(Some(stored)) = stored else {
        // SSO 전용 계정이 응답 시간으로 드러나지 않게 한다.
        burn_hash(password).await;
        return Err(invalid_credentials());
    };
    if !verify_password(password, &stored).await? {
        return Err(invalid_credentials());
    }
    let Some(user) = user_by_id(&ctx.pool, &user_id).await? else {
        return Err(invalid_credentials());
    };
    let remember = ctx
        .body_field("rememberMe")
        .and_then(serde_json::Value::as_bool)
        != Some(false);
    let row = create_session(ctx, &user.id, remember).await?;
    Ok(sign_in_reply(ctx, &row, &user, remember))
}

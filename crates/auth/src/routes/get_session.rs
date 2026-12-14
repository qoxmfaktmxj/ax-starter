//! `GET /api/auth/get-session`(Better Auth 1.7.7 `api/routes/session.mjs` `getSession`).
//!
//! cookieCache가 꺼져 있으므로 남은 `session_data` 쿠키(청크 포함)를 먼저 지운다. 세션 조회와 갱신은
//! [`crate::session::resolve`]가 맡고, 없거나 만료된 세션은 `deleteSessionCookie` 전체 목록으로 지운다.

use axum::http::{StatusCode, header};
use serde::Serialize;
use serde_json::Value;

use super::{Ctx, Outcome, Reply, SessionOut, UserOut, session_output, user_by_id};
use crate::session::{self, RefreshMode};

/// `z.coerce.boolean()`: 빈 문자열만 거짓이다(배열은 참).
fn coerce(value: Option<&Value>) -> bool {
    match value {
        None => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

fn no_store(reply: Reply) -> Reply {
    reply
        .with_header(header::CACHE_CONTROL, "no-store")
        .with_header(header::PRAGMA, "no-cache")
}

fn failed() -> Reply {
    Reply::code(
        StatusCode::INTERNAL_SERVER_ERROR,
        "FAILED_TO_GET_SESSION",
        "Failed to get session",
    )
}

pub(super) async fn handle(ctx: &Ctx) -> Outcome {
    if ctx.method == axum::http::Method::POST {
        return Err(no_store(Reply::code(
            StatusCode::METHOD_NOT_ALLOWED,
            "METHOD_NOT_ALLOWED_DEFER_SESSION_REQUIRED",
            "POST method requires deferSessionRefresh to be enabled in session config",
        )));
    }
    let disable_refresh = coerce(ctx.query.get("disableRefresh"));
    let mut jar = ctx.session_data_chunks();
    let has_token = ctx.session_token().is_some();
    if !has_token {
        return Ok(no_store(Reply::raw_json(StatusCode::OK, "null".to_owned())).with_cookies(jar));
    }
    let resolved = session::resolve(
        &ctx.pool,
        &ctx.headers,
        &ctx.cfg,
        RefreshMode::GetSession { disable_refresh },
    )
    .await;
    let resolved = match resolved {
        Ok(resolved) => resolved,
        Err(problem) if problem.code == "FAILED_TO_GET_SESSION" => {
            // 갱신 중 행이 사라졌다: deleteSessionCookie 뒤 401.
            ctx.delete_session_cookies(&mut jar);
            return Err(no_store(Reply::code(
                StatusCode::UNAUTHORIZED,
                "FAILED_TO_GET_SESSION",
                "Failed to get session",
            ))
            .with_cookies(jar));
        }
        Err(_) => return Err(no_store(failed()).with_cookies(jar)),
    };
    let Some(row) = resolved.session else {
        ctx.delete_session_cookies(&mut jar);
        return Ok(no_store(Reply::raw_json(StatusCode::OK, "null".to_owned())).with_cookies(jar));
    };
    jar.extend(resolved.set_cookies);
    let user = match user_by_id(&ctx.pool, &row.user_id).await {
        Ok(Some(user)) => user,
        Ok(None) | Err(_) => return Err(no_store(failed()).with_cookies(jar)),
    };
    #[derive(Serialize)]
    struct Body<'a> {
        session: SessionOut<'a>,
        user: UserOut<'a>,
    }
    Ok(no_store(Reply::json(
        StatusCode::OK,
        &Body {
            session: session_output(&row),
            user: user.output(),
        },
    ))
    .with_cookies(jar))
}

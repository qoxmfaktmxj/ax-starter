//! `GET /api/auth/error`(Better Auth 1.7.7 `api/routes/error.mjs`).
//!
//! OAuth 실패의 기본 도착지(`${baseURL}/error`)다. 이 프로젝트는 `onAPIError`를 설정하지 않고
//! Next를 production으로 띄우므로 Better Auth는 HTML 오류 화면 대신 `/?error=..`로 302를 준다.
//! Rust도 그 동작만 구현한다(HTML 화면은 Node 개발 모드에서만 나오는 의도된 차이).

use axum::http::{StatusCode, header};
use serde_json::Value;

use super::{Ctx, Outcome, Reply};

pub(super) fn handle(ctx: &Ctx) -> Outcome {
    Ok(Reply::empty(StatusCode::FOUND).with_header(header::LOCATION, &location(ctx)))
}

/// `URLSearchParams.get`: 같은 이름이 여러 번 나오면 첫 값이다.
fn first<'a>(ctx: &'a Ctx, name: &str) -> Option<&'a str> {
    match ctx.query.get(name)? {
        Value::Array(values) => values.first()?.as_str(),
        value => value.as_str(),
    }
}

fn location(ctx: &Ctx) -> String {
    redirect_target(first(ctx, "error"), first(ctx, "error_description"))
}

/// `/?${params}`. 코드는 `/^['A-Za-z0-9_-]+$/`에 맞지 않거나 비어 있으면 `UNKNOWN`이고,
/// 설명은 비어 있지 않을 때만 원문 그대로 붙인다.
fn redirect_target(code: Option<&str>, description: Option<&str>) -> String {
    let code = code
        .filter(|code| {
            !code.is_empty()
                && code
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'\'' | b'_' | b'-'))
        })
        .unwrap_or("UNKNOWN");
    let mut params = url::form_urlencoded::Serializer::new(String::new());
    params.append_pair("error", code);
    if let Some(description) = description.filter(|d| !d.is_empty()) {
        params.append_pair("error_description", description);
    }
    format!("/?{}", params.finish())
}

#[cfg(test)]
mod tests {
    use super::redirect_target;

    #[test]
    fn matches_next_measurements() {
        assert_eq!(
            redirect_target(Some("state_mismatch"), None),
            "/?error=state_mismatch"
        );
        assert_eq!(
            redirect_target(Some("please_restart_the_process"), Some("a b<")),
            "/?error=please_restart_the_process&error_description=a+b%3C"
        );
        assert_eq!(redirect_target(Some("<x>"), None), "/?error=UNKNOWN");
        assert_eq!(redirect_target(None, None), "/?error=UNKNOWN");
        assert_eq!(redirect_target(None, Some("")), "/?error=UNKNOWN");
        assert_eq!(redirect_target(Some("it's"), None), "/?error=it%27s");
    }
}

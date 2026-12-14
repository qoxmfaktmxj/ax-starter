//! 데스크톱 Bearer 토큰(Better Auth 1.7.7 `plugins/bearer`와 프로젝트 `auth.ts` `hooks.before`).
//!
//! 프로젝트 훅은 `Authorization`이 대소문자 무관 `bearer `로 시작하면 뒤의 원문 토큰으로
//! `desktop_authorized = true`이고 만료 전인 세션을 찾고, 없으면 401로 끝낸다. 통과하면 bearer
//! 플러그인이 그 토큰에 서명해 세션 쿠키를 덮어쓰므로 Bearer가 쿠키보다 우선한다.

use ax_kernel::time::DbTime;
use axum::http::{HeaderMap, header};
use sqlx::PgPool;

const SCHEME: &[u8] = b"bearer ";

/// `Authorization: Bearer <token>`의 토큰(JS `trim()` 적용). Bearer가 아니면 None이다.
pub(crate) fn token(headers: &HeaderMap) -> Option<String> {
    // Headers.get처럼 같은 이름의 값은 ", "로 잇고, Node처럼 바이트를 latin1로 읽는다.
    let mut values = headers.get_all(header::AUTHORIZATION).iter().peekable();
    values.peek()?;
    let joined = values
        .map(|value| {
            value
                .as_bytes()
                .iter()
                .map(|&b| char::from(b))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join(", ");
    let prefix = joined.as_bytes().get(..SCHEME.len())?;
    if !prefix.eq_ignore_ascii_case(SCHEME) {
        return None;
    }
    Some(trim_js(&joined[SCHEME.len()..]).to_owned())
}

/// 토큰이 만료 전 데스크톱 세션(`desktop_authorized = true`)의 원문 토큰인지 확인한다.
pub(crate) async fn is_desktop_session(
    pool: &PgPool,
    token: &str,
    now: DbTime,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar!(
        r#"SELECT EXISTS (SELECT 1 FROM session WHERE token = $1 AND desktop_authorized
           AND expires_at > $2) AS "found!""#,
        token,
        now as _,
    )
    .fetch_one(pool)
    .await
}

/// JS `String.prototype.trim`. 헤더는 latin1 문자만 담으므로 U+0085만 Rust 공백과 다르다.
fn trim_js(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() && c != '\u{85}')
}

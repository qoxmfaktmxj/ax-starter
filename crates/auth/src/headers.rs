//! Node가 읽는 방식의 요청 헤더.
use axum::http::{HeaderMap, header::AsHeaderName};

/// 같은 이름의 값을 `separator`로 잇고 바이트를 latin1로 읽는다. 헤더가 없으면 `None`이다.
/// `Headers.get`은 ", ", Cookie는 "; "로 잇는다.
pub(crate) fn header_text(
    headers: &HeaderMap,
    name: impl AsHeaderName,
    separator: &str,
) -> Option<String> {
    let mut values = headers.get_all(name).iter().peekable();
    values.peek()?;
    Some(
        values
            .map(|value| {
                value
                    .as_bytes()
                    .iter()
                    .map(|&b| char::from(b))
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join(separator),
    )
}

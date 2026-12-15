//! ax-org 모듈이 함께 쓰는 Zod 재현 조각. 커널 [`Fields`]에 없는, 이 크레이트의 계약에만 나오는 모양이다.

use ax_kernel::validate::{Fields, received};
use serde_json::{Map, Value};

/// `Object.fromEntries(new URL(request.url).searchParams)`. 같은 이름이 여러 번 오면 마지막 값을 쓴다.
pub(crate) fn search_params(query: Option<&str>) -> Map<String, Value> {
    form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
        .collect()
}

/// 키가 있을 때만 읽는다(`.optional()`). 키가 없으면 `Some(None)`.
pub(crate) fn optional<T>(present: bool, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    if present {
        read().map(Some)
    } else {
        Some(None)
    }
}

/// 객체가 아닌 값의 Zod 메시지.
pub(crate) fn not_object(value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected object, received {}",
        received(value)
    )
}

/// 하위 객체 `key`를 `read`로 읽고 실패를 `key` 아래로 옮긴다.
pub(crate) fn nested<'a, T>(
    g: &mut Fields<'a>,
    object: &'a Map<String, Value>,
    key: &str,
    read: impl FnOnce(&mut Fields<'a>, &'a Map<String, Value>) -> Option<T>,
) -> Option<T> {
    match object.get(key) {
        Some(Value::Object(inner)) => {
            let mut h = Fields::new(inner);
            let value = read(&mut h, inner);
            g.nest(&[Value::from(key)], h);
            value
        }
        other => {
            g.abort(key, not_object(other));
            None
        }
    }
}

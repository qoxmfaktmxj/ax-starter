//! ax-org 모듈이 함께 쓰는 Zod 재현 조각. 커널 [`Fields`]에 없는, 이 크레이트의 계약에만 나오는 모양이다.

use ax_auth::policy::{Field, for_role};
use ax_kernel::{
    actor::Actor,
    validate::{Fields, js_trim, received},
};
use serde_json::{Map, Value};

// 이미 검사한 UUID 문자열의 SQL 인자와 `row_version + 1`은 다른 크레이트도 쓰는 커널 조각이다.
pub(crate) use ax_kernel::{validate::parse_id, version::next as next_version};

const CODE: &str = "/^[A-Za-z0-9_-]+$/";
/// 사번 정규식 원문(`employeeValues.shape.employeeNo`).
pub(crate) const EMPLOYEE_NO: &str = "/^[A-Z0-9-]{1,20}$/";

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

/// `z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9_-]+$/).transform(toUpperCase)`. 길이는
/// `Fields::trimmed`가 내고, 문자열이면 길이와 별개로 trim한 값의 정규식 실패도 함께 낸다(빈 값은 min과
/// regex 둘 다).
pub(crate) fn upper_code(
    f: &mut Fields<'_>,
    object: &Map<String, Value>,
    key: &str,
) -> Option<String> {
    let sized = f.trimmed(key, 1, 20);
    let value = js_trim(object.get(key)?.as_str()?);
    let pattern = !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !pattern {
        f.fail(key, format!("Invalid string: must match pattern {CODE}"));
        return None;
    }
    sized.map(|code| code.to_ascii_uppercase())
}

/// TS `ctx.fieldGrants[field]?.write`.
pub(crate) fn can_write(actor: &Actor, field: Field) -> bool {
    for_role(&actor.role_code)
        .field_grants
        .get(&field)
        .is_some_and(|grant| grant.write)
}

/// `/^[A-Z0-9-]{1,20}$/`.
pub(crate) fn is_employee_no(text: &str) -> bool {
    (1..=20).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-')
}

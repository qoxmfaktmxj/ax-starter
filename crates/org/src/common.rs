//! ax-org 모듈이 함께 쓰는 Zod 재현 조각. 커널 [`Fields`]에 없는, 이 크레이트의 계약에만 나오는 모양이다.

use ax_auth::policy::{Field, for_role};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    time::business_date,
    validate::{Fields, js_trim, received},
};
use serde_json::{Map, Value};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::org_master::iso;

const CODE: &str = "/^[A-Za-z0-9_-]+$/";
/// 사번 정규식 원문(`employeeValues.shape.employeeNo`).
pub(crate) const EMPLOYEE_NO: &str = "/^[A-Z0-9-]{1,20}$/";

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

/// 이미 검사한 UUID 문자열을 SQL 인자로 바꾼다. 실패하면 TS의 DB 오류처럼 500이다.
pub(crate) fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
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

/// 업무 기준 시간대의 오늘(TS `businessDate(new Date())`, 앱 시계). DB 시계는 `org_master::today`다.
pub(crate) fn today() -> String {
    iso(business_date(OffsetDateTime::now_utc()))
}

/// `row_version + 1`. integer 열 한계를 넘으면 TS도 DB 오류(500)다.
pub(crate) fn next_version(version: i32) -> Result<i32, ApiProblem> {
    version.checked_add(1).ok_or_else(ApiProblem::internal)
}

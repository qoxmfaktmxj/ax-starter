use std::collections::BTreeMap;

use axum::extract::{FromRequest, Request};
use garde::{Report, Validate, error::Kind};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::{ApiProblem, http::JsonBody};

/// garde로 검증한 JSON 본문. 실패는 TS Zod 오류와 같은 422 `details`/`issues`로 바꾼다.
///
/// DTO 관례: 요청 DTO는 `#[serde(rename_all = "camelCase")]`와 snake_case 필드를 쓴다.
/// garde 오류 경로는 Rust 필드 이름이라(garde 0.22.1 `rename`은 경로에 반영되지 않는다),
/// 여기서 키 구간을 lowerCamelCase로 바꿔 Zod 경로와 맞춘다. 배열 인덱스는 그대로 둔다.
/// JSON 키가 필드 이름의 camelCase 형태가 아닌 필드(serde `rename`, 맵 키 등)는 경로가 달라질 수 있으므로
/// 그 필드의 422 경로 시험을 따로 둔다.
pub struct Valid<T>(pub T);

/// `unit_price` -> `unitPrice`. 밑줄 뒤 첫 글자를 대문자로 하고 밑줄을 뺀다.
fn camel_case(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    let mut upper = false;
    for c in key.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

impl<T, S> FromRequest<S> for Valid<T>
where
    T: DeserializeOwned + Validate,
    T::Context: Default,
    S: Send + Sync,
{
    type Rejection = ApiProblem;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let JsonBody(value) = JsonBody::<T>::from_request(request, state).await?;
        value.validate().map_err(|report| problem(&report))?;
        Ok(Self(value))
    }
}

fn problem(report: &Report) -> ApiProblem {
    validation_problem(report.iter().map(|(path, error)| {
        let segments = path
            .__iter()
            .rev()
            .filter_map(|(kind, component)| match kind {
                Kind::Key => Some(Value::from(camel_case(component.as_str()))),
                Kind::Index => component.parse::<u64>().ok().map(Value::from),
                Kind::None => None,
            })
            .collect();
        (segments, error.message().to_owned())
    }))
}

/// (경로, 메시지) 목록을 Zod `error.flatten()`의 `details`와 `issues` 형태로 바꾼다.
pub fn validation_problem(failures: impl IntoIterator<Item = (Vec<Value>, String)>) -> ApiProblem {
    let mut form_errors = Vec::new();
    let mut field_errors: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut issues = Vec::new();
    for (segments, message) in failures {
        match segments.first() {
            None => form_errors.push(message.clone()),
            Some(first) => field_errors
                .entry(
                    first
                        .as_str()
                        .map_or_else(|| first.to_string(), str::to_owned),
                )
                .or_default()
                .push(message.clone()),
        }
        issues.push(json!({ "path": segments, "message": message }));
    }
    let mut problem = ApiProblem::invalid("입력값을 확인하세요");
    problem.details = Some(Box::new(
        json!({ "formErrors": form_errors, "fieldErrors": field_errors }),
    ));
    problem.issues = Some(issues.into_boxed_slice());
    problem
}

/// Zod 4 `z.uuid()`(zod/v4/core/regexes.js `uuid()`)와 같은 판정:
/// `^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$`.
/// 대소문자는 바꾸지 않는다. 최댓값은 소문자만 받는다.
pub fn is_uuid(value: &str) -> bool {
    if value == "00000000-0000-0000-0000-000000000000"
        || value == "ffffffff-ffff-ffff-ffff-ffffffffffff"
    {
        return true;
    }
    let bytes = value.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => *b == b'-',
            14 => (b'1'..=b'8').contains(b),
            19 => matches!(b, b'8' | b'9' | b'a' | b'b' | b'A' | b'B'),
            _ => b.is_ascii_hexdigit(),
        })
}

/// garde `custom` 검증기. 실패 메시지는 Zod 기본 메시지 "Invalid UUID"다.
pub fn uuid(value: &str, _context: &()) -> garde::Result {
    if is_uuid(value) {
        Ok(())
    } else {
        Err(garde::Error::new("Invalid UUID"))
    }
}

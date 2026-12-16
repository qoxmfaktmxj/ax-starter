use std::{cmp::Ordering, collections::BTreeMap};

use axum::extract::{FromRequest, Request};
use garde::{Report, Validate, error::Kind};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};
use uuid::Uuid;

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

/// Zod 4.6.6 `z.email()` 기본 형식(`zod/v4/core/regexes.js`의 `email`):
/// `^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$`.
/// 지역부는 점으로 나눈 빈칸 없는 atom(`[A-Za-z0-9_'+-]`)이고 마지막 글자는 `'`가 아니다. 도메인 label은
/// 영숫자로 시작하는 `[A-Za-z0-9-]`이고 최상위는 영문 2자 이상이다. ASCII만 받는다.
pub fn is_email(value: &str) -> bool {
    let Some((local, domain)) = value.split_once('@') else {
        return false;
    };
    let local_char = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '\'' | '+' | '-');
    let local_ok = local
        .split('.')
        .all(|atom| !atom.is_empty() && atom.chars().all(local_char))
        && local.chars().last().is_some_and(|c| c != '\'');
    let labels: Vec<&str> = domain.split('.').collect();
    let Some((tld, hosts)) = labels.split_last() else {
        return false;
    };
    let domain_ok = !hosts.is_empty()
        && hosts.iter().all(|label| {
            label
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric())
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        })
        && tld.len() >= 2
        && tld.chars().all(|c| c.is_ascii_alphabetic());
    local_ok && domain_ok
}

/// 이미 검사한 UUID 문자열([`is_uuid`])을 SQL 인자로 바꾼다. 실패하면 TS의 DB 오류처럼 500이다.
pub fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

/// Postgres `uuid` 입력(`string_to_uuid`)이 받는 문자열: 선택적 중괄호, 16진수 32자, 4자리마다
/// 하이픈 하나 허용. TS가 경로 값을 그대로 SQL에 넘기는 자리에서 DB가 받는 값인지 판정한다(받지 않으면 TS는 500).
pub fn pg_uuid(text: &str) -> Option<Uuid> {
    let inner = match text.strip_prefix('{') {
        Some(rest) => rest.strip_suffix('}')?,
        None => text,
    };
    let bytes = inner.as_bytes();
    let mut hex = Vec::with_capacity(32);
    let mut index = 0;
    for byte_index in 0..16 {
        let pair = bytes.get(index..index + 2)?;
        if !pair.iter().all(u8::is_ascii_hexdigit) {
            return None;
        }
        hex.extend_from_slice(pair);
        index += 2;
        if bytes.get(index) == Some(&b'-') && byte_index % 2 == 1 && byte_index < 15 {
            index += 1;
        }
    }
    if index != bytes.len() {
        return None;
    }
    Uuid::try_parse_ascii(&hex).ok()
}

/// garde `custom` 검증기. 실패 메시지는 Zod 기본 메시지 "Invalid UUID"다.
pub fn uuid(value: &str, _context: &()) -> garde::Result {
    if is_uuid(value) {
        Ok(())
    } else {
        Err(garde::Error::new("Invalid UUID"))
    }
}

// ---------- Zod 4 재현(TS W 래퍼: 인증 뒤 parse, 깨진 JSON은 null로 판정) ----------
//
// garde로 표현할 수 없는 Zod 계약(discriminatedUnion, 여러 실패를 shape 순서로 모으기, `received <종류>`
// 메시지)은 아래 함수로 만든다. 메시지는 Node 24, Zod 4에서 `safeParse(...).error.issues`로 잰 문구다.

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Zod 4가 오류 메시지에 쓰는 받은 값의 종류. 키가 없으면 `undefined`다.
pub fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

/// `z.object(...)` 최상위 검사: 객체가 아니면 경로 없는 422 "Invalid input: expected object, received <종류>".
pub fn expect_object(body: &Value) -> Result<&Map<String, Value>, ApiProblem> {
    body.as_object().ok_or_else(|| {
        validation_problem([(
            Vec::new(),
            format!(
                "Invalid input: expected object, received {}",
                received(Some(body))
            ),
        )])
    })
}

/// JS `String.prototype.trim`: Rust 공백 중 U+0085는 빼고 U+FEFF를 더한다.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Zod 4 `z.iso.date()` 정규식과 같은 판정: `YYYY-MM-DD`, 그레고리력 날짜(윤년 2월 29일 포함).
/// 숫자는 ASCII만 받는다.
pub fn is_iso_date(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let number = |range: std::ops::Range<usize>| {
        bytes[range].iter().try_fold(0_u32, |total, b| {
            b.is_ascii_digit().then(|| total * 10 + u32::from(b - b'0'))
        })
    };
    let (Some(year), Some(month), Some(day)) = (number(0..4), number(5..7), number(8..10)) else {
        return false;
    };
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let last = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=last).contains(&day)
}

/// JS `Number(string)`(`z.coerce.number()`): 앞뒤 공백을 빼고, 빈 문자열은 0, 0x/0o/0b 정수,
/// 부호 있는 십진수와 `Infinity`를 읽는다. 그 밖은 NaN.
pub fn js_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() {
                return f64::NAN;
            }
            return digits
                .chars()
                .try_fold(0.0, |total: f64, c| {
                    c.to_digit(radix)
                        .map(|digit| total * f64::from(radix) + f64::from(digit))
                })
                .unwrap_or(f64::NAN);
        }
    }
    let (sign, unsigned) = match text.strip_prefix('-') {
        Some(rest) => (-1.0, rest),
        None => (1.0, text.strip_prefix('+').unwrap_or(text)),
    };
    if unsigned == "Infinity" {
        return sign * f64::INFINITY;
    }
    if !is_decimal_literal(unsigned) {
        return f64::NAN;
    }
    unsigned
        .parse::<f64>()
        .map_or(f64::NAN, |value| sign * value)
}

/// JS `Number(value)`(JSON 본문 값의 `z.coerce.number()`, 비교 연산의 ToNumber). 키가 없으면 NaN, null은 0,
/// 불리언은 0/1, 문자열은 [`js_number`]다. 배열은 `join(",")` 문자열이라 빈 배열은 0, 원소 하나는 그 원소의
/// 문자열 값(null은 빈 문자열), 둘 이상은 쉼표가 들어가 NaN이다. 객체는 `"[object Object]"`라 NaN이다.
pub fn js_number_value(value: Option<&Value>) -> f64 {
    match value {
        None | Some(Value::Object(_)) => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(text)) => js_number(text),
        Some(Value::Array(items)) => array_number(items),
    }
}

/// 배열 원소 하나의 문자열 값(`String(element)`, null은 빈 문자열)을 숫자로 읽는다.
fn array_number(items: &[Value]) -> f64 {
    match items {
        [] => 0.0,
        [Value::Null] => 0.0,
        [Value::Bool(_) | Value::Object(_)] => f64::NAN,
        [Value::Number(number)] => number.as_f64().unwrap_or(f64::NAN),
        [Value::String(text)] => js_number(text),
        [Value::Array(inner)] => array_number(inner),
        _ => f64::NAN,
    }
}

/// 키가 있을 때만 읽는다(`.optional()`). 키가 없으면 `Some(None)`.
pub fn optional<T>(present: bool, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    if present {
        read().map(Some)
    } else {
        Some(None)
    }
}

/// 객체가 아닌 값의 Zod 메시지.
pub fn not_object(value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected object, received {}",
        received(value)
    )
}

/// 하위 객체 `key`를 `read`로 읽고 실패를 `key` 아래로 옮긴다.
pub fn nested<'a, T>(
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
pub fn upper_code(f: &mut Fields<'_>, object: &Map<String, Value>, key: &str) -> Option<String> {
    let sized = f.trimmed(key, 1, 20);
    let value = js_trim(object.get(key)?.as_str()?);
    let pattern = !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !pattern {
        f.fail(key, "Invalid string: must match pattern /^[A-Za-z0-9_-]+$/");
        return None;
    }
    sized.map(|code| code.to_ascii_uppercase())
}

/// `StrUnsignedDecimalLiteral`: 숫자, 소수점, 지수만. 소수점 양쪽이 모두 비면 안 된다.
fn is_decimal_literal(text: &str) -> bool {
    let (mantissa, exponent) = match text.find(['e', 'E']) {
        Some(index) => (&text[..index], Some(&text[index + 1..])),
        None => (text, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    let mantissa_ok =
        digits(whole) && digits(fraction) && !(whole.is_empty() && fraction.is_empty());
    let exponent_ok = exponent.is_none_or(|exponent| {
        let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        !exponent.is_empty() && digits(exponent)
    });
    mantissa_ok && exponent_ok
}

/// 문자열 길이 검사 종류(`.min().max()` 또는 `.length()`).
#[derive(Clone, Copy)]
enum Length {
    Range(usize, usize),
    Exact(usize),
}

/// JS 배열 인덱스 키: 앞자리 0 없는 십진수이고 2^32 - 2 이하.
fn array_index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|index| *index != u32::MAX && index.to_string() == key)
}

/// Zod 4 object 검사처럼 shape 순서대로 필드를 읽고 실패를 모두 모은다. 정의 밖 키는 무시한다(strip).
/// 필드 함수는 실패하면 `None`을 돌려주고 실패를 쌓는다. 마지막에 [`Fields::finish`]로 결과를 만든다.
///
/// Zod는 타입 오류(`expected string`, `expected int`), enum 오류, union 오류처럼 `continue`가 없는 실패가
/// 하나라도 있으면 `.refine()`, `.superRefine()`을 건너뛴다. 그런 실패를 [`Fields::aborted`]로 알 수 있다.
/// 형식, 길이, 범위, 정의 밖 키 실패는 건너뛰게 하지 않는다.
pub struct Fields<'a> {
    object: &'a Map<String, Value>,
    failures: Vec<(Vec<Value>, String)>,
    aborted: bool,
}

impl<'a> Fields<'a> {
    pub fn new(object: &'a Map<String, Value>) -> Self {
        Self {
            object,
            failures: Vec::new(),
            aborted: false,
        }
    }

    /// `key` 경로의 실패 하나를 쌓는다.
    pub fn fail(&mut self, key: &str, message: impl Into<String>) {
        self.failures.push((vec![Value::from(key)], message.into()));
    }

    /// 중첩 경로(예: 배열 원소 `[key, index]`)의 실패 하나를 쌓는다.
    pub fn fail_path(&mut self, path: Vec<Value>, message: impl Into<String>) {
        self.failures.push((path, message.into()));
    }

    /// refine을 건너뛰게 하는 실패(타입, enum, union 오류) 하나를 쌓는다.
    pub fn abort(&mut self, key: &str, message: impl Into<String>) {
        self.fail(key, message);
        self.aborted = true;
    }

    /// 중첩 경로의 [`Fields::abort`].
    pub fn abort_path(&mut self, path: Vec<Value>, message: impl Into<String>) {
        self.fail_path(path, message);
        self.aborted = true;
    }

    /// refine을 건너뛰게 하는 실패가 있었는지.
    pub fn aborted(&self) -> bool {
        self.aborted
    }

    /// 실패가 하나라도 있는지.
    pub fn failed(&self) -> bool {
        !self.failures.is_empty()
    }

    /// 중첩 객체(배열 원소, 하위 객체)를 따로 읽은 `inner`의 실패를 `prefix` 경로 아래로 옮긴다.
    /// Zod처럼 하위 실패가 상위 refine도 건너뛰게 한다.
    pub fn nest(&mut self, prefix: &[Value], inner: Fields<'_>) {
        self.aborted |= inner.aborted;
        for (path, message) in inner.failures {
            self.failures
                .push((prefix.iter().cloned().chain(path).collect(), message));
        }
    }

    /// 실패가 없으면 `build`의 값을 돌려준다(그때는 모든 필드가 Some이다). 실패가 있으면 Zod와 같은 422다.
    pub fn finish<T>(self, build: impl FnOnce() -> Option<T>) -> Result<T, ApiProblem> {
        if self.failures.is_empty() {
            build().ok_or_else(ApiProblem::internal)
        } else {
            Err(validation_problem(self.failures))
        }
    }

    /// `z.strictObject(...)`: shape 밖 키가 있으면 필드 실패들 뒤에 경로 없는 실패 하나를 쌓는다.
    /// 필드 함수를 모두 부른 뒤 마지막에 부른다. 키는 JS 객체 키 순서(배열 인덱스 키 오름차순, 나머지는
    /// 넣은 순서)로 나열한다.
    pub fn strict(&mut self, known: &[&str]) {
        let mut indexes = Vec::new();
        let mut names = Vec::new();
        for key in self
            .object
            .keys()
            .filter(|key| !known.contains(&key.as_str()))
        {
            match array_index(key) {
                Some(index) => indexes.push((index, key)),
                None => names.push(key),
            }
        }
        indexes.sort_unstable_by_key(|(index, _)| *index);
        let keys: Vec<String> = indexes
            .into_iter()
            .map(|(_, key)| key)
            .chain(names)
            .map(|key| format!("\"{key}\""))
            .collect();
        let message = match keys.as_slice() {
            [] => return,
            [key] => format!("Unrecognized key: {key}"),
            _ => format!("Unrecognized keys: {}", keys.join(", ")),
        };
        self.failures.push((Vec::new(), message));
    }

    /// Zod는 배열 상한을 넘으면 원소 검사 없이 중단한다. 하한 위반은 refine을 막지 않는다.
    pub fn array(&mut self, key: &str, min: usize, max: usize) -> Option<&'a [Value]> {
        match self.object.get(key) {
            Some(Value::Array(items)) if items.len() > max => {
                self.abort(
                    key,
                    format!("Too big: expected array to have <={max} items"),
                );
                None
            }
            Some(Value::Array(items)) => {
                if items.len() < min {
                    self.fail(
                        key,
                        format!("Too small: expected array to have >={min} items"),
                    );
                }
                Some(items)
            }
            other => {
                self.abort(
                    key,
                    format!(
                        "Invalid input: expected array, received {}",
                        received(other)
                    ),
                );
                if matches!(other, Some(Value::String(_))) {
                    self.sized(key, min, max);
                } else {
                    self.length_after_type(key, Length::Range(min, max));
                }
                None
            }
        }
    }

    /// 배열 원소에 필드와 같은 정수 검사를 적용하고 오류 경로에 인덱스를 붙인다.
    pub fn array_int(
        &mut self,
        key: &str,
        index: usize,
        item: &Value,
        min: f64,
        max: f64,
    ) -> Option<i64> {
        let before = self.failures.len();
        let result = if let Some(n) = item.as_f64() {
            self.checked_int(key, n, min, Some(max))
        } else {
            self.abort(
                key,
                format!(
                    "Invalid input: expected number, received {}",
                    received(Some(item))
                ),
            );
            None
        };
        for (path, _) in &mut self.failures[before..] {
            path.push(Value::from(index));
        }
        result
    }

    /// `z.string()`.
    pub fn string(&mut self, key: &str) -> Option<&'a str> {
        match self.object.get(key) {
            Some(Value::String(value)) => Some(value),
            other => {
                let message = format!(
                    "Invalid input: expected string, received {}",
                    received(other)
                );
                self.abort(key, message);
                None
            }
        }
    }

    /// `z.uuid()`. 원문을 그대로 돌려준다(대소문자를 바꾸지 않는다).
    pub fn uuid(&mut self, key: &str) -> Option<String> {
        let value = self.string(key)?;
        if is_uuid(value) {
            Some(value.to_owned())
        } else {
            self.fail(key, "Invalid UUID");
            None
        }
    }

    /// `z.uuid().optional()`: 키가 없으면 `Some(None)`.
    pub fn optional_uuid(&mut self, key: &str) -> Option<Option<String>> {
        if self.object.contains_key(key) {
            self.uuid(key).map(Some)
        } else {
            Some(None)
        }
    }

    /// `z.string().trim().min(min).max(max)`. 길이는 Zod 4.6 `util.codePointLength`처럼 코드 포인트 수다
    /// (UTF-16 단위가 아니다). trim한 값을 돌려준다.
    pub fn trimmed(&mut self, key: &str, min: usize, max: usize) -> Option<String> {
        let Some(value) = self.string(key) else {
            self.length_after_type(key, Length::Range(min, max));
            return None;
        };
        let value = js_trim(value);
        let length = value.chars().count();
        if length < min {
            self.fail(
                key,
                format!("Too small: expected string to have >={min} characters"),
            );
            None
        } else if length > max {
            self.fail(
                key,
                format!("Too big: expected string to have <={max} characters"),
            );
            None
        } else {
            Some(value.to_owned())
        }
    }

    /// `z.string().min(min).max(max)`(trim 없음). 길이는 코드 포인트 수다. 원문을 돌려준다.
    pub fn sized(&mut self, key: &str, min: usize, max: usize) -> Option<&'a str> {
        let Some(value) = self.string(key) else {
            self.length_after_type(key, Length::Range(min, max));
            return None;
        };
        let length = value.chars().count();
        if length < min {
            self.fail(
                key,
                format!("Too small: expected string to have >={min} characters"),
            );
            None
        } else if length > max {
            self.fail(
                key,
                format!("Too big: expected string to have <={max} characters"),
            );
            None
        } else {
            Some(value)
        }
    }

    /// `z.string().length(length)`. 길이는 코드 포인트 수다. 원문을 돌려준다.
    pub fn exact(&mut self, key: &str, length: usize) -> Option<&'a str> {
        let Some(value) = self.string(key) else {
            self.length_after_type(key, Length::Exact(length));
            return None;
        };
        let count = value.chars().count();
        if count == length {
            return Some(value);
        }
        let side = if count > length {
            "Too big"
        } else {
            "Too small"
        };
        self.fail(
            key,
            format!("{side}: expected string to have exactly {length} characters"),
        );
        None
    }

    /// Zod 4 길이 검사(`$ZodCheckMinLength` 등)는 `when`이 `value.length !== undefined`라 문자열 타입 오류 뒤에도
    /// 배열과 `length` 키가 있는 객체에 돈다. 비교는 JS 관계 연산(ToNumber), 정확한 길이는 `===`다.
    /// 메시지의 대상은 배열이 `array ... items`, 그 밖은 `unknown`이다(Node 24, Zod 4.6에서 잰 문구).
    fn length_after_type(&mut self, key: &str, rule: Length) {
        let (length, exact_number, array) = match self.object.get(key) {
            Some(Value::Array(items)) => {
                #[allow(clippy::cast_precision_loss)]
                let length = items.len() as f64;
                (length, Some(length), true)
            }
            Some(Value::Object(map)) => match map.get("length") {
                Some(value) => (js_number_value(Some(value)), value.as_f64(), false),
                None => return,
            },
            _ => return,
        };
        let message = |side: &str, relation: &str, bound: usize| {
            if array {
                format!("{side}: expected array to have {relation}{bound} items")
            } else {
                format!("{side}: expected unknown to be {relation}{bound}")
            }
        };
        #[allow(clippy::cast_precision_loss)]
        match rule {
            Length::Range(min, max) => {
                // min 0은 `.max()`만 있는 스키마라 하한 검사가 없다.
                // JS `length >= min`이 거짓(NaN 포함)이면 실패다.
                if min > 0
                    && matches!(
                        length.partial_cmp(&(min as f64)),
                        None | Some(Ordering::Less)
                    )
                {
                    self.fail(key, message("Too small", ">=", min));
                }
                if matches!(
                    length.partial_cmp(&(max as f64)),
                    None | Some(Ordering::Greater)
                ) {
                    self.fail(key, message("Too big", "<=", max));
                }
            }
            Length::Exact(bound) => {
                if exact_number != Some(bound as f64) {
                    let side = if length > bound as f64 {
                        "Too big"
                    } else {
                        "Too small"
                    };
                    self.fail(key, message(side, "exactly ", bound));
                }
            }
        }
    }

    /// `z.string().regex(re)`. `matches`는 정규식과 같은 판정, `source`는 JS 정규식 원문(`/^...$/`)이다.
    pub fn pattern(
        &mut self,
        key: &str,
        matches: impl Fn(&str) -> bool,
        source: &str,
    ) -> Option<String> {
        let value = self.string(key)?;
        if matches(value) {
            Some(value.to_owned())
        } else {
            self.fail(key, format!("Invalid string: must match pattern {source}"));
            None
        }
    }

    /// `z.iso.date()`.
    pub fn iso_date(&mut self, key: &str) -> Option<String> {
        let value = self.string(key)?;
        if is_iso_date(value) {
            Some(value.to_owned())
        } else {
            self.fail(key, "Invalid ISO date");
            None
        }
    }

    /// `z.enum([...])`(값 두 개 이상). 문자열이 아니거나 없어도 같은 메시지다. 맞는 값을 돌려준다.
    pub fn one_of(&mut self, key: &str, options: &[&'static str]) -> Option<&'static str> {
        let value = self.object.get(key).and_then(Value::as_str);
        if let Some(option) = options.iter().find(|option| Some(**option) == value) {
            return Some(option);
        }
        let expected = options
            .iter()
            .map(|option| format!("\"{option}\""))
            .collect::<Vec<_>>()
            .join("|");
        self.abort(key, format!("Invalid option: expected one of {expected}"));
        None
    }

    /// `z.number()`. JS처럼 모든 숫자를 배정밀도로 읽는다.
    fn number(&mut self, key: &str) -> Option<f64> {
        match self.object.get(key) {
            Some(Value::Number(number)) => Some(number.as_f64().unwrap_or(f64::NAN)),
            other => {
                let message = format!(
                    "Invalid input: expected number, received {}",
                    received(other)
                );
                self.abort(key, message);
                None
            }
        }
    }

    /// `z.number().int().min(min).max(max)`.
    pub fn int(&mut self, key: &str, min: f64, max: Option<f64>) -> Option<i64> {
        let value = self.number(key)?;
        self.checked_int(key, value, min, max)
    }

    /// `z.number().int().positive()`(`max`가 있으면 `.max(max)`까지).
    pub fn positive(&mut self, key: &str, max: Option<f64>) -> Option<i64> {
        let value = self.number(key)?;
        self.checked_positive(key, value, max)
    }

    /// [`Fields::positive`]의 숫자 판정: 정수 검사(안전 정수 범위 포함) 뒤 >0을 따로 본다. 0 이하이면 max는
    /// 실패할 수 없어 Zod의 검사 순서(int, positive, max)와 메시지 순서가 같다. `z.coerce.number()` 필드는
    /// [`js_number`]로 바꾼 값을 넘긴다.
    pub fn checked_positive(&mut self, key: &str, value: f64, max: Option<f64>) -> Option<i64> {
        let checked = self.checked_int(key, value, f64::NEG_INFINITY, max);
        if value.is_finite() && value.fract() == 0.0 && value <= 0.0 {
            self.fail(key, "Too small: expected number to be >0");
            return None;
        }
        checked
    }

    /// Zod 4 숫자 검사: NaN, 무한대, 소수는 그 오류 하나만 내고, 정수는 안전 정수 범위, min, max를 모두 본다.
    /// `z.coerce.number()` 필드는 [`js_number`]로 바꾼 값을 넘긴다.
    pub fn checked_int(
        &mut self,
        key: &str,
        value: f64,
        min: f64,
        max: Option<f64>,
    ) -> Option<i64> {
        if value.is_nan() {
            self.abort(key, "Invalid input: expected number, received NaN");
            return None;
        }
        if value.is_infinite() {
            let sign = if value < 0.0 { "-" } else { "" };
            let message = format!("Invalid input: expected number, received {sign}Infinity");
            self.abort(key, message);
            return None;
        }
        if value.fract() != 0.0 {
            self.abort(key, "Invalid input: expected int, received number");
            return None;
        }
        let before = self.failures.len();
        if value > MAX_SAFE_INTEGER {
            self.fail(key, "Too big: expected int to be <=9007199254740991");
        }
        if value < -MAX_SAFE_INTEGER {
            self.fail(key, "Too small: expected int to be >=-9007199254740991");
        }
        if value < min {
            self.fail(key, format!("Too small: expected number to be >={min}"));
        }
        if let Some(max) = max.filter(|max| value > *max) {
            self.fail(key, format!("Too big: expected number to be <={max}"));
        }
        // 여기까지 오면 안전 정수 범위 안의 정수다.
        #[allow(clippy::cast_possible_truncation)]
        (self.failures.len() == before).then_some(value as i64)
    }
}

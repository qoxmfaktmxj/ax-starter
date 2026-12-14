//! 요청 DTO. TS `packages/contracts/projects.ts`의 `projectCommand`, `projectQuery`(Zod 4)와
//! 같은 판정, 같은 422 `details`/`issues` 메시지, 같은 해시 입력을 만든다.

use ax_kernel::{
    ApiProblem,
    validate::{is_uuid, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value};

/// `projectCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서(orgId, requestId, action, 나머지)와 같아
/// 그대로 해시 입력이 된다(projects/service.ts:202 `command(..., input, ...)`).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectCommand {
    /// 원문 문자열. ORG 범위 조직 대조는 TS처럼 문자열 비교다(service.ts:200).
    pub org_id: String,
    pub request_id: String,
    #[serde(flatten)]
    pub action: Action,
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Action {
    Project {
        title: String,
        owner_id: String,
        budget: String,
    },
    Task {
        project_id: String,
        title: String,
        owner_id: String,
    },
    Status {
        task_id: String,
        row_version: i64,
        status: TaskStatus,
    },
    Time {
        task_id: String,
        employee_id: String,
        date: String,
        minutes: i64,
        hourly_rate: String,
    },
}

/// 상태 변경 명령이 받는 값(`z.enum(["DOING", "DONE"])`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum TaskStatus {
    Doing,
    Done,
}

impl TaskStatus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Doing => "DOING",
            Self::Done => "DONE",
        }
    }
}

const DISCRIMINATOR: &str =
    "Invalid discriminator value. Expected 'project' | 'task' | 'status' | 'time'";
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

impl ProjectCommand {
    /// `projectCommand.parse(body)`. 실패하면 Zod 오류와 같은 422다(http.ts:75-88).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let Some(object) = body.as_object() else {
            return Err(validation_problem([(
                Vec::new(),
                format!(
                    "Invalid input: expected object, received {}",
                    received(Some(body))
                ),
            )]));
        };
        let action = object.get("action").and_then(Value::as_str);
        if !matches!(action, Some("project" | "task" | "status" | "time")) {
            return Err(validation_problem([(
                vec![Value::from("action")],
                DISCRIMINATOR.to_owned(),
            )]));
        }
        let mut f = Fields::new(object);
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let action = match action {
            Some("project") => {
                let title = f.title("title");
                let owner_id = f.uuid("ownerId");
                let budget = f.digits("budget");
                (|| {
                    Some(Action::Project {
                        title: title?,
                        owner_id: owner_id?,
                        budget: budget?,
                    })
                })()
            }
            Some("task") => {
                let project_id = f.uuid("projectId");
                let title = f.title("title");
                let owner_id = f.uuid("ownerId");
                (|| {
                    Some(Action::Task {
                        project_id: project_id?,
                        title: title?,
                        owner_id: owner_id?,
                    })
                })()
            }
            Some("status") => {
                let task_id = f.uuid("taskId");
                let row_version = f.int("rowVersion", 1.0, None);
                let status = f.status("status");
                (|| {
                    Some(Action::Status {
                        task_id: task_id?,
                        row_version: row_version?,
                        status: status?,
                    })
                })()
            }
            _ => {
                let task_id = f.uuid("taskId");
                let employee_id = f.uuid("employeeId");
                let date = f.date("date");
                let minutes = f.int("minutes", 1.0, Some(1440.0));
                let hourly_rate = f.digits("hourlyRate");
                (|| {
                    Some(Action::Time {
                        task_id: task_id?,
                        employee_id: employee_id?,
                        date: date?,
                        minutes: minutes?,
                        hourly_rate: hourly_rate?,
                    })
                })()
            }
        };
        f.finish(|| {
            Some(Self {
                org_id: org_id?,
                request_id: request_id?,
                action: action?,
            })
        })
    }

    /// `"projects." + input.action`(service.ts:198).
    pub(super) fn operation(&self) -> &'static str {
        match self.action {
            Action::Project { .. } => "projects.project",
            Action::Task { .. } => "projects.task",
            Action::Status { .. } => "projects.status",
            Action::Time { .. } => "projects.time",
        }
    }

    /// 성공 감사 `changedFields`(service.ts:188-193).
    pub(super) fn changed_fields(&self) -> &'static [&'static str] {
        match self.action {
            Action::Project { .. } => &["title", "ownerId", "budget"],
            Action::Task { .. } => &["projectId", "title", "ownerId", "status"],
            Action::Status { .. } => &["status", "rowVersion"],
            Action::Time { .. } => &[
                "taskId",
                "employeeId",
                "date",
                "minutes",
                "hourlyRate",
                "cost",
            ],
        }
    }

    /// 해시 입력: `projectCommand.parse` 결과 전체(모듈 계획 0.2절 `projects.*`).
    pub(super) fn hash_input(&self) -> Value {
        // 문자열과 정수만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// `projectQuery.parse(Object.fromEntries(searchParams))` 결과.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct ProjectQuery {
    pub org_id: Option<String>,
    pub project_id: Option<String>,
    pub page: i64,
}

impl ProjectQuery {
    /// 같은 이름이 여러 번 오면 `Object.fromEntries`처럼 마지막 값을 쓴다.
    pub(super) fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object: Map<String, Value> =
            form_urlencoded::parse(query.unwrap_or_default().as_bytes())
                .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
                .collect();
        let mut f = Fields::new(&object);
        let org_id = f.optional_uuid("orgId");
        let project_id = f.optional_uuid("projectId");
        // `z.coerce.number().int().min(1).max(10000).default(1)`: 없으면 1, 있으면 JS `Number(값)`.
        let page = match object.get("page").and_then(Value::as_str) {
            None => Some(1),
            Some(raw) => f.checked_int("page", js_number(raw), 1.0, Some(10_000.0)),
        };
        f.finish(|| {
            Some(Self {
                org_id: org_id?,
                project_id: project_id?,
                page: page?,
            })
        })
    }
}

/// Zod 4 object 검사처럼 shape 순서대로 필드를 읽고 실패를 모두 모은다.
struct Fields<'a> {
    object: &'a Map<String, Value>,
    failures: Vec<(Vec<Value>, String)>,
}

impl<'a> Fields<'a> {
    fn new(object: &'a Map<String, Value>) -> Self {
        Self {
            object,
            failures: Vec::new(),
        }
    }

    fn fail(&mut self, key: &str, message: impl Into<String>) {
        self.failures.push((vec![Value::from(key)], message.into()));
    }

    /// 실패가 없으면 `build`의 값을 돌려준다(그때는 모든 필드가 Some이다).
    fn finish<T>(self, build: impl FnOnce() -> Option<T>) -> Result<T, ApiProblem> {
        if self.failures.is_empty() {
            build().ok_or_else(ApiProblem::internal)
        } else {
            Err(validation_problem(self.failures))
        }
    }

    /// `z.string()`.
    fn string(&mut self, key: &str) -> Option<&'a str> {
        match self.object.get(key) {
            Some(Value::String(value)) => Some(value),
            other => {
                let message = format!(
                    "Invalid input: expected string, received {}",
                    received(other)
                );
                self.fail(key, message);
                None
            }
        }
    }

    /// `z.uuid()`. 원문을 그대로 돌려준다.
    fn uuid(&mut self, key: &str) -> Option<String> {
        let value = self.string(key)?;
        if is_uuid(value) {
            Some(value.to_owned())
        } else {
            self.fail(key, "Invalid UUID");
            None
        }
    }

    /// `z.uuid().optional()`: 키가 없으면 `Some(None)`.
    fn optional_uuid(&mut self, key: &str) -> Option<Option<String>> {
        if self.object.contains_key(key) {
            self.uuid(key).map(Some)
        } else {
            Some(None)
        }
    }

    /// `z.string().trim().min(1).max(120)`. 길이는 JS처럼 UTF-16 단위다.
    fn title(&mut self, key: &str) -> Option<String> {
        let value = js_trim(self.string(key)?);
        let length = value.encode_utf16().count();
        if length < 1 {
            self.fail(key, "Too small: expected string to have >=1 characters");
            None
        } else if length > 120 {
            self.fail(key, "Too big: expected string to have <=120 characters");
            None
        } else {
            Some(value.to_owned())
        }
    }

    /// `z.string().regex(/^(0|[1-9]\d{0,14})$/)`(금액).
    fn digits(&mut self, key: &str) -> Option<String> {
        let value = self.string(key)?;
        let bytes = value.as_bytes();
        let valid = value == "0"
            || (matches!(bytes.first(), Some(b'1'..=b'9'))
                && bytes.len() <= 15
                && bytes.iter().all(u8::is_ascii_digit));
        if valid {
            Some(value.to_owned())
        } else {
            self.fail(
                key,
                r"Invalid string: must match pattern /^(0|[1-9]\d{0,14})$/",
            );
            None
        }
    }

    /// `z.iso.date()`: `YYYY-MM-DD`, 그레고리력 날짜(윤년 2월 29일 포함).
    fn date(&mut self, key: &str) -> Option<String> {
        let value = self.string(key)?;
        if is_iso_date(value) {
            Some(value.to_owned())
        } else {
            self.fail(key, "Invalid ISO date");
            None
        }
    }

    /// `z.enum(["DOING", "DONE"])`. 문자열이 아니거나 없어도 같은 메시지다.
    fn status(&mut self, key: &str) -> Option<TaskStatus> {
        match self.object.get(key).and_then(Value::as_str) {
            Some("DOING") => Some(TaskStatus::Doing),
            Some("DONE") => Some(TaskStatus::Done),
            _ => {
                self.fail(key, r#"Invalid option: expected one of "DOING"|"DONE""#);
                None
            }
        }
    }

    /// `z.number().int().min(min).max(max)`. JS처럼 모든 숫자를 배정밀도로 읽는다.
    fn int(&mut self, key: &str, min: f64, max: Option<f64>) -> Option<i64> {
        match self.object.get(key) {
            Some(Value::Number(number)) => {
                let value = number.as_f64().unwrap_or(f64::NAN);
                self.checked_int(key, value, min, max)
            }
            other => {
                let message = format!(
                    "Invalid input: expected number, received {}",
                    received(other)
                );
                self.fail(key, message);
                None
            }
        }
    }

    /// Zod 4 숫자 검사: NaN, 무한대, 소수는 그 오류 하나만 내고, 정수는 안전 정수 범위, min, max를 모두 본다.
    fn checked_int(&mut self, key: &str, value: f64, min: f64, max: Option<f64>) -> Option<i64> {
        if value.is_nan() {
            self.fail(key, "Invalid input: expected number, received NaN");
            return None;
        }
        if value.is_infinite() {
            let sign = if value < 0.0 { "-" } else { "" };
            let message = format!("Invalid input: expected number, received {sign}Infinity");
            self.fail(key, message);
            return None;
        }
        if value.fract() != 0.0 {
            self.fail(key, "Invalid input: expected int, received number");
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

/// Zod 4가 오류 메시지에 쓰는 받은 값의 종류.
fn received(value: Option<&Value>) -> &'static str {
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

/// JS `String.prototype.trim`: Rust 공백 중 U+0085는 빼고 U+FEFF를 더한다.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

/// Zod 4 `z.iso.date()` 정규식과 같은 판정. 숫자는 ASCII만 받는다.
fn is_iso_date(text: &str) -> bool {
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

/// JS `Number(string)`: 앞뒤 공백을 빼고, 빈 문자열은 0, 0x/0o/0b 정수, 부호 있는 십진수와
/// `Infinity`를 읽는다. 그 밖은 NaN. ax-server `receipts.rs`의 같은 이름 함수와 같다.
fn js_number(text: &str) -> f64 {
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{ProjectCommand, ProjectQuery};

    /// `scripts/command-vectors.mjs projects`가 TS 호출 지점(projects/service.ts:196-209)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/projects.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let operations = fixture["operations"].as_array().unwrap();
        let names: Vec<&str> = operations
            .iter()
            .map(|op| op["operation"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "projects.project",
                "projects.task",
                "projects.status",
                "projects.time"
            ]
        );
        for op in operations {
            for case in op["cases"].as_array().unwrap() {
                let name = case["name"].as_str().unwrap();
                let input = ProjectCommand::parse(&case["body"]).unwrap();
                assert_eq!(input.operation(), op["operation"], "{name}");
                let hashed = input.hash_input();
                assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
                assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
            }
        }
    }

    const ID: &str = "11111111-1111-4111-8111-111111111111";

    fn issues(problem: &ax_kernel::ApiProblem) -> Vec<(Value, String)> {
        problem
            .issues
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|issue| {
                (
                    issue["path"].clone(),
                    issue["message"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    /// Node 24, Zod 4에서 `projectCommand.safeParse(body).error.issues`로 잰 경로와 메시지.
    #[test]
    fn command_errors_match_zod() {
        let string = |got: &str| format!("Invalid input: expected string, received {got}");
        let uuid = "Invalid UUID".to_owned();
        let pattern = r"Invalid string: must match pattern /^(0|[1-9]\d{0,14})$/".to_owned();
        let option = r#"Invalid option: expected one of "DOING"|"DONE""#.to_owned();
        let int = "Invalid input: expected int, received number".to_owned();
        let discriminator =
            "Invalid discriminator value. Expected 'project' | 'task' | 'status' | 'time'"
                .to_owned();
        let cases: Vec<(Value, Vec<(Value, String)>)> = vec![
            (
                Value::Null,
                vec![(
                    json!([]),
                    "Invalid input: expected object, received null".into(),
                )],
            ),
            (
                json!([]),
                vec![(
                    json!([]),
                    "Invalid input: expected object, received array".into(),
                )],
            ),
            (
                json!("x"),
                vec![(
                    json!([]),
                    "Invalid input: expected object, received string".into(),
                )],
            ),
            (json!({}), vec![(json!(["action"]), discriminator.clone())]),
            (
                json!({ "action": 1, "orgId": "x" }),
                vec![(json!(["action"]), discriminator)],
            ),
            (
                json!({ "action": "project" }),
                vec![
                    (json!(["orgId"]), string("undefined")),
                    (json!(["requestId"]), string("undefined")),
                    (json!(["title"]), string("undefined")),
                    (json!(["ownerId"]), string("undefined")),
                    (json!(["budget"]), string("undefined")),
                ],
            ),
            (
                json!({ "action": "project", "orgId": "x", "requestId": 1, "title": "   ",
                        "ownerId": null, "budget": "01", "extra": 1 }),
                vec![
                    (json!(["orgId"]), uuid.clone()),
                    (json!(["requestId"]), string("number")),
                    (
                        json!(["title"]),
                        "Too small: expected string to have >=1 characters".into(),
                    ),
                    (json!(["ownerId"]), string("null")),
                    (json!(["budget"]), pattern.clone()),
                ],
            ),
            (
                json!({ "action": "task", "orgId": ID, "requestId": ID, "projectId": ID,
                        "ownerId": ID, "title": "가".repeat(121) }),
                vec![(
                    json!(["title"]),
                    "Too big: expected string to have <=120 characters".into(),
                )],
            ),
            (
                json!({ "action": "status", "taskId": "x", "rowVersion": 0, "status": "TODO" }),
                vec![
                    (json!(["orgId"]), string("undefined")),
                    (json!(["requestId"]), string("undefined")),
                    (json!(["taskId"]), uuid.clone()),
                    (
                        json!(["rowVersion"]),
                        "Too small: expected number to be >=1".into(),
                    ),
                    (json!(["status"]), option.clone()),
                ],
            ),
            (
                json!({ "action": "status", "orgId": ID, "requestId": ID, "taskId": ID,
                        "rowVersion": 1.5, "status": 1 }),
                vec![
                    (json!(["rowVersion"]), int.clone()),
                    (json!(["status"]), option),
                ],
            ),
            (
                json!({ "action": "status", "orgId": ID, "requestId": ID, "taskId": ID,
                        "rowVersion": "1", "status": "DONE" }),
                vec![(
                    json!(["rowVersion"]),
                    "Invalid input: expected number, received string".into(),
                )],
            ),
            (
                json!({ "action": "status", "orgId": ID, "requestId": ID, "taskId": ID,
                        "rowVersion": -1e20, "status": "DONE" }),
                vec![
                    (
                        json!(["rowVersion"]),
                        "Too small: expected int to be >=-9007199254740991".into(),
                    ),
                    (
                        json!(["rowVersion"]),
                        "Too small: expected number to be >=1".into(),
                    ),
                ],
            ),
            (
                json!({ "action": "status", "orgId": ID, "requestId": ID, "taskId": ID,
                        "rowVersion": 9_007_199_254_740_993_u64, "status": "DONE" }),
                vec![(
                    json!(["rowVersion"]),
                    "Too big: expected int to be <=9007199254740991".into(),
                )],
            ),
            (
                json!({ "action": "time", "orgId": ID, "requestId": ID, "taskId": ID,
                        "employeeId": "", "date": "2026-02-30", "minutes": 1441,
                        "hourlyRate": "-1" }),
                vec![
                    (json!(["employeeId"]), uuid),
                    (json!(["date"]), "Invalid ISO date".into()),
                    (
                        json!(["minutes"]),
                        "Too big: expected number to be <=1440".into(),
                    ),
                    (json!(["hourlyRate"]), pattern),
                ],
            ),
            (
                json!({ "action": "time", "orgId": ID, "requestId": ID, "taskId": ID,
                        "employeeId": ID, "date": "1900-02-29", "minutes": 1e20,
                        "hourlyRate": 1 }),
                vec![
                    (json!(["date"]), "Invalid ISO date".into()),
                    (
                        json!(["minutes"]),
                        "Too big: expected int to be <=9007199254740991".into(),
                    ),
                    (
                        json!(["minutes"]),
                        "Too big: expected number to be <=1440".into(),
                    ),
                    (json!(["hourlyRate"]), string("number")),
                ],
            ),
            (
                json!({ "action": "time", "orgId": ID, "requestId": ID, "taskId": ID,
                        "employeeId": ID, "date": 20_260_101, "minutes": true,
                        "hourlyRate": "1" }),
                vec![
                    (json!(["date"]), string("number")),
                    (
                        json!(["minutes"]),
                        "Invalid input: expected number, received boolean".into(),
                    ),
                ],
            ),
        ];
        for (body, expected) in cases {
            let problem = ProjectCommand::parse(&body).unwrap_err();
            assert_eq!(problem.status.as_u16(), 422, "{body}");
            assert_eq!(problem.message, "입력값을 확인하세요", "{body}");
            assert_eq!(issues(&problem), expected, "{body}");
        }
    }

    /// Zod 출력: `.trim()`은 JS 공백(U+FEFF 포함, U+0085 제외)을 빼고, 길이는 UTF-16 단위,
    /// 정의 밖 키는 버리고, 요청 ID와 UUID는 대소문자를 바꾸지 않는다. 2000-02-29와 0000-01-01은 유효하다.
    #[test]
    fn command_output_matches_zod() {
        let upper = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
        let input = ProjectCommand::parse(&json!({
            "action": "task", "orgId": ID, "requestId": "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",
            "projectId": upper, "ownerId": ID, "title": "\u{feff}\u{a0} 가 \u{85}", "extra": 1
        }))
        .unwrap();
        assert_eq!(input.operation(), "projects.task");
        assert_eq!(
            input.changed_fields(),
            ["projectId", "title", "ownerId", "status"]
        );
        assert_eq!(
            command::stringify(&input.hash_input()),
            format!(
                r#"{{"orgId":"{ID}","requestId":"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA","action":"task","projectId":"{upper}","title":"가 {nel}","ownerId":"{ID}"}}"#,
                nel = '\u{85}'
            )
        );
        let emoji = ProjectCommand::parse(&json!({
            "action": "project", "orgId": ID, "requestId": ID, "ownerId": ID, "budget": "0",
            "title": "😀".repeat(61)
        }))
        .unwrap_err();
        assert_eq!(
            issues(&emoji),
            [(
                json!(["title"]),
                "Too big: expected string to have <=120 characters".to_owned()
            )]
        );
        for date in ["2000-02-29", "0000-01-01", "2024-02-29", "9999-12-31"] {
            let input = ProjectCommand::parse(&json!({
                "action": "time", "orgId": ID, "requestId": ID, "taskId": ID, "employeeId": ID,
                "date": date, "minutes": 1.0, "hourlyRate": "999999999999999"
            }))
            .unwrap();
            assert_eq!(input.operation(), "projects.time");
            assert_eq!(input.hash_input()["minutes"], json!(1), "{date}");
            assert_eq!(input.hash_input()["date"], date);
        }
        for date in [
            "2100-02-29",
            "2026-13-01",
            "2026-04-31",
            "２０２６-01-01",
            "2026-1-01",
        ] {
            let problem = ProjectCommand::parse(&json!({
                "action": "time", "orgId": ID, "requestId": ID, "taskId": ID, "employeeId": ID,
                "date": date, "minutes": 1, "hourlyRate": "1"
            }))
            .unwrap_err();
            assert_eq!(
                issues(&problem),
                [(json!(["date"]), "Invalid ISO date".to_owned())],
                "{date}"
            );
        }
        let status = ProjectCommand::parse(&json!({
            "action": "status", "orgId": ID, "requestId": ID, "taskId": ID,
            "rowVersion": 3, "status": "DONE"
        }))
        .unwrap();
        assert_eq!(status.changed_fields(), ["status", "rowVersion"]);
        assert_eq!(
            command::stringify(&status.hash_input()),
            format!(
                r#"{{"orgId":"{ID}","requestId":"{ID}","action":"status","taskId":"{ID}","rowVersion":3,"status":"DONE"}}"#
            )
        );
    }

    /// Node 24, Zod 4에서 `projectQuery.safeParse(Object.fromEntries(searchParams))`로 잰 결과.
    #[test]
    fn query_matches_zod() {
        let ok: &[(&str, Option<&str>, Option<&str>, i64)] = &[
            ("", None, None, 1),
            ("foo=x", None, None, 1),
            ("page=+0x10", None, None, 16),
            ("page=%202%20", None, None, 2),
            ("page=1e3", None, None, 1000),
            ("page=x&page=3", None, None, 3),
            (
                "orgId=AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA&projectId=00000000-0000-0000-0000-000000000000",
                Some("AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA"),
                Some("00000000-0000-0000-0000-000000000000"),
                1,
            ),
        ];
        for (query, org_id, project_id, page) in ok {
            assert_eq!(
                ProjectQuery::parse(Some(query)).unwrap(),
                ProjectQuery {
                    org_id: org_id.map(str::to_owned),
                    project_id: project_id.map(str::to_owned),
                    page: *page,
                },
                "{query}"
            );
        }
        assert_eq!(ProjectQuery::parse(None).unwrap().page, 1);
        let page = |message: &str| vec![(json!(["page"]), message.to_owned())];
        let small = "Too small: expected number to be >=1";
        let failed: Vec<(&str, Vec<(Value, String)>)> = vec![
            ("page=0", page(small)),
            ("page=", page(small)),
            ("page=-3", page(small)),
            (
                "page=-0x10",
                page("Invalid input: expected number, received NaN"),
            ),
            (
                "page=abc",
                page("Invalid input: expected number, received NaN"),
            ),
            (
                "page=1.5",
                page("Invalid input: expected int, received number"),
            ),
            (
                "page=Infinity",
                page("Invalid input: expected number, received Infinity"),
            ),
            (
                "page=-Infinity",
                page("Invalid input: expected number, received -Infinity"),
            ),
            ("page=10001", page("Too big: expected number to be <=10000")),
            (
                "page=1e20",
                vec![
                    (
                        json!(["page"]),
                        "Too big: expected int to be <=9007199254740991".to_owned(),
                    ),
                    (
                        json!(["page"]),
                        "Too big: expected number to be <=10000".to_owned(),
                    ),
                ],
            ),
            (
                "page=a&projectId=&orgId=x",
                vec![
                    (json!(["orgId"]), "Invalid UUID".to_owned()),
                    (json!(["projectId"]), "Invalid UUID".to_owned()),
                    (
                        json!(["page"]),
                        "Invalid input: expected number, received NaN".to_owned(),
                    ),
                ],
            ),
        ];
        for (query, expected) in failed {
            let problem = ProjectQuery::parse(Some(query)).unwrap_err();
            assert_eq!(problem.status.as_u16(), 422, "{query}");
            assert_eq!(issues(&problem), expected, "{query}");
        }
    }
}

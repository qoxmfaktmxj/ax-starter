//! 요청과 응답 DTO. TS `packages/contracts/chat.ts`의 `chatCommand`, `readReceipt`, `chatQuery`, `chatSignal`(Zod 4)과
//! 같은 판정, 같은 422 `details`/`issues` 메시지, 같은 해시 입력을 만든다.
//! 문자열 길이는 Zod 4.6처럼 코드 포인트로 센다(커널 `Fields::trimmed`).

use std::collections::BTreeSet;

use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, is_uuid, js_number, received, validation_problem},
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const INT4_MAX: f64 = 2_147_483_647.0;
const COMMAND_DISCRIMINATOR: &str = "Invalid discriminator value. Expected 'create' | 'invite' | 'send' | 'notifications' | 'retention'";
const QUERY_DISCRIMINATOR: &str =
    "Invalid discriminator value. Expected 'rooms' | 'people' | 'room' | 'retention'";

/// `z.number().int().positive()`(`max`가 있으면 `.max(max)`). `z.coerce.number()` 필드는 [`js_number`] 값을 넘긴다.
/// 소수, NaN, 무한대는 그 오류 하나, 정수는 안전 정수 범위, `>0`, max를 모두 본다.
fn positive(f: &mut Fields, key: &str, value: f64, max: Option<f64>) -> Option<i64> {
    if value.is_nan() {
        f.fail(key, "Invalid input: expected number, received NaN");
        return None;
    }
    if value.is_infinite() {
        let sign = if value < 0.0 { "-" } else { "" };
        f.fail(
            key,
            format!("Invalid input: expected number, received {sign}Infinity"),
        );
        return None;
    }
    if value.fract() != 0.0 {
        f.fail(key, "Invalid input: expected int, received number");
        return None;
    }
    let mut ok = true;
    let mut fail = |f: &mut Fields, message: String| {
        f.fail(key, message);
        ok = false;
    };
    if value > MAX_SAFE_INTEGER {
        fail(
            f,
            "Too big: expected int to be <=9007199254740991".to_owned(),
        );
    }
    if value < -MAX_SAFE_INTEGER {
        fail(
            f,
            "Too small: expected int to be >=-9007199254740991".to_owned(),
        );
    }
    if value <= 0.0 {
        fail(f, "Too small: expected number to be >0".to_owned());
    }
    if let Some(max) = max.filter(|max| value > *max) {
        fail(f, format!("Too big: expected number to be <={max}"));
    }
    // 여기까지 오면 안전 정수 범위 안의 정수다.
    #[allow(clippy::cast_possible_truncation)]
    ok.then_some(value as i64)
}

/// JSON 숫자 필드의 [`positive`].
fn positive_number(f: &mut Fields, object: &Map<String, Value>, key: &str) -> Option<i64> {
    match object.get(key) {
        Some(Value::Number(number)) => positive(f, key, number.as_f64().unwrap_or(f64::NAN), None),
        other => {
            let message = format!(
                "Invalid input: expected number, received {}",
                received(other)
            );
            f.fail(key, message);
            None
        }
    }
}

/// `z.array(z.uuid()).min(1).max(100).transform((ids) => [...new Set(ids)].sort())`.
/// 길이가 범위 밖이면 원소 검사 없이 그 오류 하나다(Zod 4.6.6에서 잰 동작). 원소 오류 경로는 `[key, index]`다.
/// 결과는 중복을 빼고 JS 기본 정렬(UTF-16 단위, UUID는 ASCII라 바이트 순서와 같다)한 원문이다.
fn employee_ids(f: &mut Fields, object: &Map<String, Value>, key: &str) -> Option<Vec<String>> {
    let items = match object.get(key) {
        Some(Value::Array(items)) => items,
        other => {
            let message = format!(
                "Invalid input: expected array, received {}",
                received(other)
            );
            f.fail(key, message);
            return None;
        }
    };
    if items.is_empty() {
        f.fail(key, "Too small: expected array to have >=1 items");
        return None;
    }
    if items.len() > 100 {
        f.fail(key, "Too big: expected array to have <=100 items");
        return None;
    }
    let mut ids = BTreeSet::new();
    let mut ok = true;
    for (index, item) in items.iter().enumerate() {
        let path = vec![Value::from(key), Value::from(index)];
        match item {
            Value::String(id) if is_uuid(id) => {
                ids.insert(id.clone());
            }
            Value::String(_) => {
                f.fail_path(path, "Invalid UUID");
                ok = false;
            }
            other => {
                let message = format!(
                    "Invalid input: expected string, received {}",
                    received(Some(other))
                );
                f.fail_path(path, message);
                ok = false;
            }
        }
    }
    ok.then(|| ids.into_iter().collect())
}

// 초대 기록 범위(`z.enum(["sinceInvite", "all"])`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatHistory)]
pub(crate) enum History {
    SinceInvite,
    All,
}

// 방 알림(`notificationMode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
#[schema(as = ChatNotificationMode)]
pub(crate) enum Mode {
    All,
    Mentions,
    Off,
}

impl Mode {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Mentions => "mentions",
            Self::Off => "off",
        }
    }
}

// `chatCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서와 같아 그대로 해시 입력의 두 번째 원소가 된다
// (chat/service.ts:479-480). 문자열 id는 원문 그대로다(대소문자를 바꾸지 않는다).
// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(crate) enum ChatCommand {
    #[serde(rename_all = "camelCase")]
    Create {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(min_length = 1, max_length = 80)]
        title: String,
        #[schema(min_items = 1, max_items = 100)]
        employee_ids: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Invite {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        room_id: String,
        #[schema(min_items = 1, max_items = 100)]
        employee_ids: Vec<String>,
        history: History,
    },
    #[serde(rename_all = "camelCase")]
    Send {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        room_id: String,
        #[schema(min_length = 1, max_length = 4000)]
        body: String,
    },
    #[serde(rename_all = "camelCase")]
    Notifications {
        #[schema(format = Uuid)]
        room_id: String,
        #[schema(format = Uuid)]
        request_id: String,
        mode: Mode,
        #[schema(minimum = 1)]
        version: i64,
    },
    #[serde(rename_all = "camelCase")]
    Retention {
        #[schema(format = Uuid)]
        request_id: String,
        days: i64,
        #[schema(minimum = 1)]
        version: i64,
    },
}

impl ChatCommand {
    /// `chatCommand.parse(body)`. 실패하면 Zod 오류와 같은 422다(http.ts:75-88).
    pub(crate) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let action = object.get("action").and_then(Value::as_str);
        let mut f = Fields::new(object);
        let command = match action {
            Some("create") => {
                let request_id = f.uuid("requestId");
                let title = f.trimmed("title", 1, 80);
                let employee_ids = employee_ids(&mut f, object, "employeeIds");
                f.strict(&["action", "requestId", "title", "employeeIds"]);
                (|| {
                    Some(Self::Create {
                        request_id: request_id?,
                        title: title?,
                        employee_ids: employee_ids?,
                    })
                })()
            }
            Some("invite") => {
                let request_id = f.uuid("requestId");
                let room_id = f.uuid("roomId");
                let employee_ids = employee_ids(&mut f, object, "employeeIds");
                let history = f.one_of("history", &["sinceInvite", "all"]).map(|history| {
                    if history == "all" {
                        History::All
                    } else {
                        History::SinceInvite
                    }
                });
                f.strict(&["action", "requestId", "roomId", "employeeIds", "history"]);
                (|| {
                    Some(Self::Invite {
                        request_id: request_id?,
                        room_id: room_id?,
                        employee_ids: employee_ids?,
                        history: history?,
                    })
                })()
            }
            Some("send") => {
                let request_id = f.uuid("requestId");
                let room_id = f.uuid("roomId");
                let body = f.trimmed("body", 1, 4000);
                f.strict(&["action", "requestId", "roomId", "body"]);
                (|| {
                    Some(Self::Send {
                        request_id: request_id?,
                        room_id: room_id?,
                        body: body?,
                    })
                })()
            }
            Some("notifications") => {
                let room_id = f.uuid("roomId");
                let request_id = f.uuid("requestId");
                let mode = f
                    .one_of("mode", &["all", "mentions", "off"])
                    .map(|mode| match mode {
                        "all" => Mode::All,
                        "mentions" => Mode::Mentions,
                        _ => Mode::Off,
                    });
                let version = positive_number(&mut f, object, "version");
                f.strict(&["action", "roomId", "requestId", "mode", "version"]);
                (|| {
                    Some(Self::Notifications {
                        room_id: room_id?,
                        request_id: request_id?,
                        mode: mode?,
                        version: version?,
                    })
                })()
            }
            Some("retention") => {
                let request_id = f.uuid("requestId");
                // `z.union([z.literal(0), z.literal(30)])`: 두 값 밖은 경로만 있는 "Invalid input"이다.
                let days = match object.get("days").and_then(Value::as_f64) {
                    Some(0.0) => Some(0),
                    Some(30.0) => Some(30),
                    _ => {
                        f.fail("days", "Invalid input");
                        None
                    }
                };
                let version = positive_number(&mut f, object, "version");
                f.strict(&["action", "requestId", "days", "version"]);
                (|| {
                    Some(Self::Retention {
                        request_id: request_id?,
                        days: days?,
                        version: version?,
                    })
                })()
            }
            _ => {
                return Err(validation_problem([(
                    vec![Value::from("action")],
                    COMMAND_DISCRIMINATOR.to_owned(),
                )]));
            }
        };
        f.finish(|| command)
    }

    /// `chat.${cmd.action}`(chat/service.ts:478).
    pub(crate) fn operation(&self) -> &'static str {
        match self {
            Self::Create { .. } => "chat.create",
            Self::Invite { .. } => "chat.invite",
            Self::Send { .. } => "chat.send",
            Self::Notifications { .. } => "chat.notifications",
            Self::Retention { .. } => "chat.retention",
        }
    }

    pub(crate) fn request_id(&self) -> &str {
        match self {
            Self::Create { request_id, .. }
            | Self::Invite { request_id, .. }
            | Self::Send { request_id, .. }
            | Self::Notifications { request_id, .. }
            | Self::Retention { request_id, .. } => request_id,
        }
    }

    /// 해시 입력 `[employeeId, cmd]`(chat/service.ts:479-480). employeeId는 재조회한 계정의 직원 id다.
    pub(crate) fn hash_input(&self, employee_id: &str) -> Value {
        // 문자열, 정수, 문자열 배열만 있어 직렬화는 실패하지 않는다.
        json!([employee_id, serde_json::to_value(self).unwrap_or_default()])
    }
}

/// `readReceipt.parse(body)` 결과.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReadReceipt {
    #[schema(format = Uuid)]
    pub room_id: String,
    #[schema(minimum = 0, maximum = 2147483647)]
    pub through: i64,
}

impl ReadReceipt {
    pub(crate) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let room_id = f.uuid("roomId");
        let through = f.int("through", 0.0, Some(INT4_MAX));
        f.strict(&["roomId", "through"]);
        f.finish(|| {
            Some(Self {
                room_id: room_id?,
                through: through?,
            })
        })
    }
}

/// `chatQuery.parse(Object.fromEntries(searchParams))` 결과.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ChatQuery {
    Rooms,
    People {
        q: String,
    },
    Room {
        room_id: String,
        before: Option<i64>,
    },
    Retention,
}

impl ChatQuery {
    /// 같은 이름이 여러 번 오면 `Object.fromEntries`처럼 마지막 값을 쓴다.
    pub(crate) fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object: Map<String, Value> =
            form_urlencoded::parse(query.unwrap_or_default().as_bytes())
                .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
                .collect();
        let view = object.get("view").and_then(Value::as_str);
        let mut f = Fields::new(&object);
        let query = match view {
            Some("rooms") => {
                f.strict(&["view"]);
                Some(Self::Rooms)
            }
            Some("retention") => {
                f.strict(&["view"]);
                Some(Self::Retention)
            }
            Some("people") => {
                let q = f.trimmed("q", 1, 254);
                f.strict(&["view", "q"]);
                q.map(|q| Self::People { q })
            }
            Some("room") => {
                let room_id = f.uuid("roomId");
                // `z.coerce.number().int().positive().max(2147483647).optional()`.
                let before = match object.get("before").and_then(Value::as_str) {
                    None => Some(None),
                    Some(raw) => {
                        positive(&mut f, "before", js_number(raw), Some(INT4_MAX)).map(Some)
                    }
                };
                f.strict(&["view", "roomId", "before"]);
                (|| {
                    Some(Self::Room {
                        room_id: room_id?,
                        before: before?,
                    })
                })()
            }
            _ => {
                return Err(validation_problem([(
                    vec![Value::from("view")],
                    QUERY_DISCRIMINATOR.to_owned(),
                )]));
            }
        };
        f.finish(|| query)
    }
}

/// `chatSignal`(contracts/chat.ts:57-71): `pg_notify('ax_chat_events', ...)` 본문. 문자열 id는 원문이다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Signal {
    Message {
        room_id: String,
        seq: i64,
    },
    Room {
        room_id: String,
    },
    Read {
        room_id: Option<String>,
        employee_id: String,
    },
    Notifications {
        room_id: String,
        employee_id: String,
    },
    Retention,
}

impl Signal {
    /// `chatSignal.parse(JSON.parse(payload))`. 정의 밖 키는 무시한다. 실패는 `None`.
    pub fn parse(payload: &str) -> Option<Self> {
        let value: Value = serde_json::from_str(payload).ok()?;
        let object = value.as_object()?;
        let mut f = Fields::new(object);
        let signal = match object.get("kind").and_then(Value::as_str)? {
            "message" => {
                let room_id = f.uuid("roomId");
                let seq = positive_number(&mut f, object, "seq");
                (|| {
                    Some(Self::Message {
                        room_id: room_id?,
                        seq: seq?,
                    })
                })()
            }
            "room" => f.uuid("roomId").map(|room_id| Self::Room { room_id }),
            "read" => {
                let room_id = f.optional_uuid("roomId");
                let employee_id = f.uuid("employeeId");
                (|| {
                    Some(Self::Read {
                        room_id: room_id?,
                        employee_id: employee_id?,
                    })
                })()
            }
            "notifications" => {
                let room_id = f.uuid("roomId");
                let employee_id = f.uuid("employeeId");
                (|| {
                    Some(Self::Notifications {
                        room_id: room_id?,
                        employee_id: employee_id?,
                    })
                })()
            }
            "retention" => Some(Self::Retention),
            _ => return None,
        };
        f.finish(|| signal).ok()
    }

    /// TS `JSON.stringify(event)`와 같은 키 순서의 JSON(chat/service.ts:528-543, :565, :576).
    pub fn to_json(&self) -> Value {
        match self {
            Self::Message { room_id, seq } => {
                json!({ "kind": "message", "roomId": room_id, "seq": seq })
            }
            Self::Room { room_id } => json!({ "kind": "room", "roomId": room_id }),
            Self::Read {
                room_id: Some(room_id),
                employee_id,
            } => json!({ "kind": "read", "roomId": room_id, "employeeId": employee_id }),
            Self::Read {
                room_id: None,
                employee_id,
            } => json!({ "kind": "read", "employeeId": employee_id }),
            Self::Notifications {
                room_id,
                employee_id,
            } => json!({ "kind": "notifications", "employeeId": employee_id, "roomId": room_id }),
            Self::Retention => json!({ "kind": "retention" }),
        }
    }
}

/// 검증을 마친 UUID 문자열(`z.uuid()`). Postgres와 같이 대소문자를 가리지 않고 읽는다.
pub(crate) fn uuid_of(text: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(text).map_err(|_| ApiProblem::internal())
}

// ---------- 응답 ----------
// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatRoomSummary)]
pub struct RoomSummary {
    pub id: Uuid,
    pub title: String,
    pub unread: i32,
    pub notification_mode: String,
    pub notification_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatRoomsView)]
pub(crate) struct RoomsView {
    pub rooms: Vec<RoomSummary>,
    pub employee_id: Uuid,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatPerson)]
pub(crate) struct Person {
    pub id: Uuid,
    pub name: String,
    pub employee_no: String,
    pub organization: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatPeopleView)]
pub(crate) struct PeopleView {
    pub people: Vec<Person>,
    pub has_more: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatMember)]
pub(crate) struct Member {
    pub id: Uuid,
    pub name: String,
    pub employee_no: String,
    pub mentionable: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatMessage)]
pub(crate) struct Message {
    pub seq: i32,
    pub sender_id: Uuid,
    pub sender: String,
    pub body: String,
    pub sent_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatRoomView)]
pub(crate) struct RoomView {
    pub id: Uuid,
    pub title: String,
    pub people: Vec<Member>,
    pub messages: Vec<Message>,
    pub has_older: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ChatRetentionView)]
pub(crate) struct RetentionView {
    pub days: i32,
    pub version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(untagged)]
pub(crate) enum ChatView {
    Rooms(RoomsView),
    People(PeopleView),
    Room(RoomView),
    Retention(RetentionView),
}

// 명령 응답(TS `Reply`). 값이 없는 키는 내보내지 않는다.
#[derive(Debug, Default, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChatReply {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub room_id: Option<Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seq: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub days: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i32>,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = ChatReadReply)]
pub(crate) struct ReadReply {
    pub ok: bool,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{ChatCommand, ChatQuery, ReadReceipt, Signal};

    /// `scripts/command-vectors.mjs chat`이 TS 호출 지점(chat/service.ts:470-481)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/chat.json"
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
                "chat.create",
                "chat.invite",
                "chat.send",
                "chat.notifications",
                "chat.retention"
            ]
        );
        let mut count = 0;
        for op in operations {
            for case in op["cases"].as_array().unwrap() {
                let name = case["name"].as_str().unwrap();
                let input = ChatCommand::parse(&case["body"]).unwrap();
                assert_eq!(input.operation(), op["operation"], "{name}");
                let hashed = input.hash_input(case["ctx"]["employeeId"].as_str().unwrap());
                assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
                assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
                count += 1;
            }
        }
        assert_eq!(count, 7);
    }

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

    const ID: &str = "6f1c2a1e-0000-4000-8000-000000000001";
    const ID2: &str = "6f1c2a1e-0000-4000-8000-000000000002";

    /// Node 24, Zod 4.6.6에서 `chatCommand.safeParse(body).error.issues`로 잰 경로와 메시지
    /// (`output/task-3.6/zod-probe.ts`, `zod-probe2.ts`, `zod-probe3.ts`).
    #[test]
    fn command_errors_match_zod() {
        let discriminator = "Invalid discriminator value. Expected 'create' | 'invite' | 'send' | 'notifications' | 'retention'";
        let undefined = |kind: &str| format!("Invalid input: expected {kind}, received undefined");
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
            (json!({}), vec![(json!(["action"]), discriminator.into())]),
            (
                json!({"action": 1}),
                vec![(json!(["action"]), discriminator.into())],
            ),
            (
                json!({"action": "create"}),
                vec![
                    (json!(["requestId"]), undefined("string")),
                    (json!(["title"]), undefined("string")),
                    (json!(["employeeIds"]), undefined("array")),
                ],
            ),
            (
                json!({"action": "create", "requestId": "x", "title": "  ", "employeeIds": [], "extra": 1, "z": 2}),
                vec![
                    (json!(["requestId"]), "Invalid UUID".into()),
                    (
                        json!(["title"]),
                        "Too small: expected string to have >=1 characters".into(),
                    ),
                    (
                        json!(["employeeIds"]),
                        "Too small: expected array to have >=1 items".into(),
                    ),
                    (json!([]), r#"Unrecognized keys: "extra", "z""#.into()),
                ],
            ),
            (
                json!({"action": "create", "requestId": 1, "title": 3, "employeeIds": "x"}),
                vec![
                    (
                        json!(["requestId"]),
                        "Invalid input: expected string, received number".into(),
                    ),
                    (
                        json!(["title"]),
                        "Invalid input: expected string, received number".into(),
                    ),
                    (
                        json!(["employeeIds"]),
                        "Invalid input: expected array, received string".into(),
                    ),
                ],
            ),
            (
                json!({"action": "create", "requestId": ID, "title": "a".repeat(81), "employeeIds": ["bad", ID, 5]}),
                vec![
                    (
                        json!(["title"]),
                        "Too big: expected string to have <=80 characters".into(),
                    ),
                    (json!(["employeeIds", 0]), "Invalid UUID".into()),
                    (
                        json!(["employeeIds", 2]),
                        "Invalid input: expected string, received number".into(),
                    ),
                ],
            ),
            (
                json!({"action": "create", "requestId": ID, "title": "t", "employeeIds": vec![ID; 101]}),
                vec![(
                    json!(["employeeIds"]),
                    "Too big: expected array to have <=100 items".into(),
                )],
            ),
            (
                json!({"action": "create", "requestId": ID, "title": "t", "employeeIds": std::iter::once(json!("bad")).chain(std::iter::repeat_n(json!(ID), 100)).collect::<Vec<_>>()}),
                vec![(
                    json!(["employeeIds"]),
                    "Too big: expected array to have <=100 items".into(),
                )],
            ),
            (
                json!({"action": "create", "requestId": ID, "title": "t", "employeeIds": [], "0": 1, "b": 2, "1": 3}),
                vec![
                    (
                        json!(["employeeIds"]),
                        "Too small: expected array to have >=1 items".into(),
                    ),
                    (json!([]), r#"Unrecognized keys: "0", "1", "b""#.into()),
                ],
            ),
            (
                json!({"action": "invite", "requestId": ID, "roomId": "r", "employeeIds": {}, "history": "x"}),
                vec![
                    (json!(["roomId"]), "Invalid UUID".into()),
                    (
                        json!(["employeeIds"]),
                        "Invalid input: expected array, received object".into(),
                    ),
                    (
                        json!(["history"]),
                        r#"Invalid option: expected one of "sinceInvite"|"all""#.into(),
                    ),
                ],
            ),
            (
                json!({"action": "send", "requestId": ID, "roomId": ID, "body": " \n "}),
                vec![(
                    json!(["body"]),
                    "Too small: expected string to have >=1 characters".into(),
                )],
            ),
            (
                json!({"action": "send", "requestId": ID, "roomId": ID, "body": "a".repeat(4001)}),
                vec![(
                    json!(["body"]),
                    "Too big: expected string to have <=4000 characters".into(),
                )],
            ),
            (
                json!({"action": "notifications", "roomId": ID, "requestId": ID, "mode": "x", "version": 0}),
                vec![
                    (
                        json!(["mode"]),
                        r#"Invalid option: expected one of "all"|"mentions"|"off""#.into(),
                    ),
                    (
                        json!(["version"]),
                        "Too small: expected number to be >0".into(),
                    ),
                ],
            ),
            (
                json!({"action": "notifications", "roomId": ID, "requestId": ID, "mode": "all", "version": 1.5}),
                vec![(
                    json!(["version"]),
                    "Invalid input: expected int, received number".into(),
                )],
            ),
            (
                json!({"action": "notifications", "roomId": ID, "requestId": ID, "mode": "all", "version": "1"}),
                vec![(
                    json!(["version"]),
                    "Invalid input: expected number, received string".into(),
                )],
            ),
            (
                json!({"action": "notifications"}),
                vec![
                    (json!(["roomId"]), undefined("string")),
                    (json!(["requestId"]), undefined("string")),
                    (
                        json!(["mode"]),
                        r#"Invalid option: expected one of "all"|"mentions"|"off""#.into(),
                    ),
                    (json!(["version"]), undefined("number")),
                ],
            ),
            (
                json!({"action": "retention", "requestId": ID, "days": 7, "version": 1}),
                vec![(json!(["days"]), "Invalid input".into())],
            ),
            (
                json!({"action": "retention", "requestId": ID, "days": "30", "version": 1}),
                vec![(json!(["days"]), "Invalid input".into())],
            ),
            (
                json!({"action": "retention"}),
                vec![
                    (json!(["requestId"]), undefined("string")),
                    (json!(["days"]), "Invalid input".into()),
                    (json!(["version"]), undefined("number")),
                ],
            ),
            (
                json!({"action": "retention", "requestId": ID, "days": 30, "version": 1e300}),
                vec![(
                    json!(["version"]),
                    "Too big: expected int to be <=9007199254740991".into(),
                )],
            ),
        ];
        for (body, expected) in cases {
            let problem = ChatCommand::parse(&body).expect_err(&body.to_string());
            assert_eq!(issues(&problem), expected, "{body}");
        }
    }

    /// 길이는 코드 포인트, 배열은 중복 제거 뒤 정렬, 문자열 id는 원문이다(Zod 4.6.6에서 잰 결과).
    #[test]
    fn command_output_matches_zod() {
        let parsed = ChatCommand::parse(&json!({
            "action": "create", "requestId": ID.to_uppercase(), "title": " t ",
            "employeeIds": [ID2, ID, ID, ID.to_uppercase()]
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&parsed).unwrap(),
            json!({"action": "create", "requestId": ID.to_uppercase(), "title": "t",
                   "employeeIds": [ID.to_uppercase(), ID, ID2]})
        );
        assert!(
            ChatCommand::parse(&json!({
                "action": "create", "requestId": ID, "title": "😀".repeat(80), "employeeIds": [ID]
            }))
            .is_ok()
        );
        let body = ChatCommand::parse(&json!({
            "action": "send", "requestId": ID, "roomId": ID, "body": "\u{3000}\u{feff} a \u{85}"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&body).unwrap()["body"],
            json!("a \u{85}")
        );
        assert!(
            ChatCommand::parse(&json!({
                "action": "send", "requestId": ID, "roomId": ID, "body": "😀".repeat(2001)
            }))
            .is_ok()
        );
        let notifications = ChatCommand::parse(&json!({
            "action": "notifications", "version": 2, "mode": "off", "requestId": ID, "roomId": ID2
        }))
        .unwrap();
        assert_eq!(
            command::stringify(&notifications.hash_input(ID)),
            format!(
                r#"["{ID}",{{"action":"notifications","roomId":"{ID2}","requestId":"{ID}","mode":"off","version":2}}]"#
            )
        );
    }

    /// `output/task-3.6/zod-probe.log`의 create-emoji80, create-emoji41, send-emoji: Zod 4.6.6은 모두 받는다
    /// (UTF-16 단위로 세면 80자를 넘는 41자부터 거절했을 것이다). 81자는 거절한다.
    #[test]
    fn emoji_lengths_match_zod_probe() {
        let create = |title: String| {
            ChatCommand::parse(&json!({
                "action": "create", "requestId": ID, "title": title, "employeeIds": [ID]
            }))
        };
        for count in [80, 41] {
            let parsed = create("😀".repeat(count)).unwrap();
            assert_eq!(
                serde_json::to_value(&parsed).unwrap()["title"],
                json!("😀".repeat(count))
            );
        }
        assert_eq!(
            issues(&create("😀".repeat(81)).unwrap_err()),
            [(
                json!(["title"]),
                "Too big: expected string to have <=80 characters".to_owned()
            )]
        );
        let send = ChatCommand::parse(&json!({
            "action": "send", "requestId": ID, "roomId": ID, "body": "😀".repeat(2001)
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&send).unwrap()["body"],
            json!("😀".repeat(2001))
        );
    }

    #[test]
    fn receipt_errors_match_zod() {
        let cases: Vec<(Value, Vec<(Value, String)>)> = vec![
            (
                Value::Null,
                vec![(
                    json!([]),
                    "Invalid input: expected object, received null".into(),
                )],
            ),
            (
                json!({}),
                vec![
                    (
                        json!(["roomId"]),
                        "Invalid input: expected string, received undefined".into(),
                    ),
                    (
                        json!(["through"]),
                        "Invalid input: expected number, received undefined".into(),
                    ),
                ],
            ),
            (
                json!({"roomId": "x", "through": -1, "extra": 1}),
                vec![
                    (json!(["roomId"]), "Invalid UUID".into()),
                    (
                        json!(["through"]),
                        "Too small: expected number to be >=0".into(),
                    ),
                    (json!([]), r#"Unrecognized key: "extra""#.into()),
                ],
            ),
            (
                json!({"roomId": ID, "through": 2_147_483_648_i64}),
                vec![(
                    json!(["through"]),
                    "Too big: expected number to be <=2147483647".into(),
                )],
            ),
            (
                json!({"roomId": ID, "through": 1.5}),
                vec![(
                    json!(["through"]),
                    "Invalid input: expected int, received number".into(),
                )],
            ),
            (
                json!({"roomId": ID, "through": "1"}),
                vec![(
                    json!(["through"]),
                    "Invalid input: expected number, received string".into(),
                )],
            ),
        ];
        for (body, expected) in cases {
            let problem = ReadReceipt::parse(&body).expect_err(&body.to_string());
            assert_eq!(issues(&problem), expected, "{body}");
        }
        let ok = ReadReceipt::parse(&json!({"roomId": ID.to_uppercase(), "through": 0})).unwrap();
        assert_eq!(
            (ok.room_id.as_str(), ok.through),
            (ID.to_uppercase().as_str(), 0)
        );
    }

    #[test]
    fn query_matches_zod() {
        let discriminator =
            "Invalid discriminator value. Expected 'rooms' | 'people' | 'room' | 'retention'";
        let room = format!("view=room&roomId={ID}");
        let cases: Vec<(String, Vec<(Value, String)>)> = vec![
            (String::new(), vec![(json!(["view"]), discriminator.into())]),
            (
                "view=x".into(),
                vec![(json!(["view"]), discriminator.into())],
            ),
            (
                "view=rooms&x=1".into(),
                vec![(json!([]), r#"Unrecognized key: "x""#.into())],
            ),
            (
                "view=people".into(),
                vec![(
                    json!(["q"]),
                    "Invalid input: expected string, received undefined".into(),
                )],
            ),
            (
                "view=people&q=%20%20".into(),
                vec![(
                    json!(["q"]),
                    "Too small: expected string to have >=1 characters".into(),
                )],
            ),
            (
                format!("view=people&q={}", "a".repeat(255)),
                vec![(
                    json!(["q"]),
                    "Too big: expected string to have <=254 characters".into(),
                )],
            ),
            (
                "view=room".into(),
                vec![(
                    json!(["roomId"]),
                    "Invalid input: expected string, received undefined".into(),
                )],
            ),
            (
                "view=room&roomId=x&before=0".into(),
                vec![
                    (json!(["roomId"]), "Invalid UUID".into()),
                    (
                        json!(["before"]),
                        "Too small: expected number to be >0".into(),
                    ),
                ],
            ),
            (
                format!("{room}&before="),
                vec![(
                    json!(["before"]),
                    "Too small: expected number to be >0".into(),
                )],
            ),
            (
                format!("{room}&before=abc"),
                vec![(
                    json!(["before"]),
                    "Invalid input: expected number, received NaN".into(),
                )],
            ),
            (
                format!("{room}&before=1.5"),
                vec![(
                    json!(["before"]),
                    "Invalid input: expected int, received number".into(),
                )],
            ),
            (
                format!("{room}&before=2147483648"),
                vec![(
                    json!(["before"]),
                    "Too big: expected number to be <=2147483647".into(),
                )],
            ),
            (
                format!("{room}&before=Infinity"),
                vec![(
                    json!(["before"]),
                    "Invalid input: expected number, received Infinity".into(),
                )],
            ),
            (
                "view=retention&extra=1&a=2".into(),
                vec![(json!([]), r#"Unrecognized keys: "extra", "a""#.into())],
            ),
        ];
        for (query, expected) in cases {
            let problem = ChatQuery::parse(Some(&query)).expect_err(&query);
            assert_eq!(issues(&problem), expected, "{query}");
        }
        assert_eq!(
            ChatQuery::parse(Some("view=people&q=%20a%20")).unwrap(),
            ChatQuery::People { q: "a".into() }
        );
        assert_eq!(
            ChatQuery::parse(Some(&format!("{room}&before=%200x10%20"))).unwrap(),
            ChatQuery::Room {
                room_id: ID.into(),
                before: Some(16)
            }
        );
        assert_eq!(
            ChatQuery::parse(Some(&format!("{room}&before=1&before=2"))).unwrap(),
            ChatQuery::Room {
                room_id: ID.into(),
                before: Some(2)
            }
        );
        assert_eq!(
            ChatQuery::parse(Some("view=retention&view=rooms")).unwrap(),
            ChatQuery::Rooms
        );
    }

    #[test]
    fn signals_parse_like_chat_signal() {
        assert_eq!(
            Signal::parse(&format!(
                r#"{{"kind":"read","employeeId":"{ID}","extra":1}}"#
            )),
            Some(Signal::Read {
                room_id: None,
                employee_id: ID.into()
            })
        );
        assert_eq!(
            Signal::parse(&format!(r#"{{"kind":"message","roomId":"{ID}","seq":0}}"#)),
            None
        );
        assert_eq!(Signal::parse(r#"{"kind":"x"}"#), None);
        assert_eq!(Signal::parse("not json"), None);
        for signal in [
            Signal::Message {
                room_id: ID.into(),
                seq: 3,
            },
            Signal::Room { room_id: ID.into() },
            Signal::Read {
                room_id: Some(ID.into()),
                employee_id: ID2.into(),
            },
            Signal::Read {
                room_id: None,
                employee_id: ID2.into(),
            },
            Signal::Notifications {
                room_id: ID.into(),
                employee_id: ID2.into(),
            },
            Signal::Retention,
        ] {
            let text = command::stringify(&signal.to_json());
            assert_eq!(Signal::parse(&text), Some(signal), "{text}");
        }
        assert_eq!(
            command::stringify(
                &Signal::Notifications {
                    room_id: ID.into(),
                    employee_id: ID2.into()
                }
                .to_json()
            ),
            format!(r#"{{"kind":"notifications","employeeId":"{ID2}","roomId":"{ID}"}}"#)
        );
    }
}

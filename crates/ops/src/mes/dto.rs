//! `packages/contracts/mes.ts`의 세 명령과 같은 판정. 응답 타입은 조회하는 모듈에 둔다.
use ax_kernel::{
    ApiProblem,
    validate::{
        Fields, expect_object, is_uuid, js_number, js_trim, nested, optional, parse_id, received,
        validation_problem,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::manufacturing::{list, quantity::matches_decimal};

type Body = Map<String, Value>;

const AMOUNT: &str = r"/^\d{1,12}(\.\d{1,6})?$/";
const CLOCK: &str = r"/^([01]\d|2[0-3]):[0-5]\d$/";

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesCommand)]
pub(super) struct Command<T> {
    pub org_id: Uuid,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[serde(flatten)]
    pub action: T,
}

/// 수정할 행. 새로 등록할 때는 없다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesEdit)]
pub(super) struct Edit {
    pub id: Uuid,
    #[schema(minimum = 1)]
    pub row_version: i64,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = MesMasterHead)]
pub(super) struct Head {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub edit: Option<Edit>,
    #[schema(min_length = 1, max_length = 40)]
    pub code: String,
    #[schema(min_length = 1, max_length = 120)]
    pub name: String,
    pub active: bool,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesTimes)]
pub(super) struct Times {
    #[schema(minimum = 0, maximum = 1440)]
    pub setup_minutes: i32,
    #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
    pub cycle_seconds: String,
    #[schema(max_length = 1000)]
    pub instruction: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = MesProcessInput)]
pub(super) struct Process {
    #[serde(flatten)]
    pub head: Head,
    #[serde(flatten)]
    pub times: Times,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesShiftInput)]
pub(super) struct Shift {
    #[serde(flatten)]
    pub head: Head,
    pub starts_at: String,
    pub ends_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub break_starts_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub break_ends_at: Option<String>,
    #[schema(min_items = 1, max_items = 7)]
    pub weekdays: Vec<i32>,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = MesReasonInput)]
pub(super) struct Reason {
    #[serde(flatten)]
    pub head: Head,
    #[schema(pattern = "^(DEFECT|STOP)$")]
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, pattern = "^(PLANNED|BREAKDOWN|SETUP|WAIT)$")]
    pub loss: Option<&'static str>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesEquipmentInput)]
pub(super) struct Equipment {
    pub equipment_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub work_center_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesLotRuleInput)]
pub(super) struct LotRule {
    pub item_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub row_version: Option<i64>,
    #[schema(min_length = 1, max_length = 20)]
    pub prefix: String,
    #[schema(pattern = "^(DAY|MONTH|YEAR)$")]
    pub period: &'static str,
    #[schema(minimum = 2, maximum = 6)]
    pub digits: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 1, maximum = 36500)]
    pub shelf_life_days: Option<i32>,
}

/// 라우팅 공정 하나의 표준. `mes_work_standards.steps`에 이 모양으로 저장한다.
#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesStep)]
pub(super) struct Step {
    pub process_id: Uuid,
    #[serde(flatten)]
    pub times: Times,
    #[schema(max_items = 50)]
    pub material_ids: Vec<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesStandardInput)]
pub(super) struct Standard {
    pub routing_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub row_version: Option<i64>,
    #[schema(min_items = 1, max_items = 30)]
    pub steps: Vec<Step>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
#[schema(as = MesMasterAction)]
pub(super) enum MasterAction {
    Process(Process),
    Shift(Shift),
    Reason(Reason),
    Equipment(Equipment),
    LotRule(LotRule),
    Standard(Standard),
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
#[schema(as = MesOrderAction)]
pub(super) enum OrderAction {
    #[serde(rename_all = "camelCase")]
    Release {
        order_id: Uuid,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, format = Date)]
        due_on: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Withdraw { order_id: Uuid, row_version: i64 },
    #[serde(rename_all = "camelCase")]
    Void {
        event_id: Uuid,
        row_version: i64,
        #[schema(min_length = 1, max_length = 500)]
        note: String,
    },
    #[serde(rename_all = "camelCase")]
    Receive { order_id: Uuid, row_version: i64 },
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MesWork)]
pub(super) struct Work {
    pub operation_id: Uuid,
    pub row_version: i64,
    /// 사번. 비우면 로그인한 계정으로만 기록한다.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, max_length = 20)]
    pub worker: Option<String>,
    #[serde(flatten)]
    pub action: WorkAction,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
#[schema(as = MesWorkAction)]
pub(super) enum WorkAction {
    #[serde(rename_all = "camelCase")]
    Start {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        equipment_id: Option<Uuid>,
    },
    #[serde(rename_all = "camelCase")]
    Resume {
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        equipment_id: Option<Uuid>,
    },
    #[serde(rename_all = "camelCase")]
    Feed {
        item_id: Uuid,
        #[schema(min_length = 1, max_length = 60)]
        lot_code: String,
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        quantity: String,
    },
    #[serde(rename_all = "camelCase")]
    Report {
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        good: String,
        #[schema(pattern = r"^\d{1,12}(\.\d{1,6})?$")]
        scrap: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false)]
        reason_id: Option<Uuid>,
    },
    #[serde(rename_all = "camelCase")]
    Stop {
        reason_id: Uuid,
        #[schema(max_length = 500)]
        note: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, minimum = 0, maximum = 20160)]
        minutes_ago: Option<i32>,
    },
    Complete,
}

fn id(f: &mut Fields<'_>, key: &str) -> Option<Uuid> {
    parse_id(&f.uuid(key)?).ok()
}

fn optional_id(f: &mut Fields<'_>, obj: &Body, key: &str) -> Option<Option<Uuid>> {
    optional(obj.contains_key(key), || id(f, key))
}

fn version(f: &mut Fields<'_>) -> Option<i64> {
    f.positive("rowVersion", None)
}

fn int(f: &mut Fields<'_>, key: &str, min: f64, max: f64) -> Option<i32> {
    i32::try_from(f.int(key, min, Some(max))?).ok()
}

fn amount(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let text = js_trim(f.string(key)?);
    if !matches_decimal(text, 12, false) {
        f.fail(key, format!("Invalid string: must match pattern {AMOUNT}"));
        return None;
    }
    Some(text.to_owned())
}

fn positive(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let text = amount(f, key)?;
    if js_number(&text) <= 0. {
        f.fail(key, "Invalid input");
        return None;
    }
    Some(text)
}

fn clock(f: &mut Fields<'_>, key: &str) -> Option<String> {
    f.pattern(
        key,
        |text| {
            let digits = text
                .bytes()
                .map(|b| if b.is_ascii_digit() { b'0' } else { b });
            digits.eq(*b"00:00") && text[..2] < *"24" && text[3..] < *"60"
        },
        CLOCK,
    )
}

fn times(f: &mut Fields<'_>) -> Option<Times> {
    let setup_minutes = int(f, "setupMinutes", 0., 1440.);
    let cycle_seconds = positive(f, "cycleSeconds");
    let instruction = f.trimmed("instruction", 0, 1000);
    Some(Times {
        setup_minutes: setup_minutes?,
        cycle_seconds: cycle_seconds?,
        instruction: instruction?,
    })
}

fn head<'a>(f: &mut Fields<'a>, obj: &'a Body) -> Option<Head> {
    let edit = optional(obj.contains_key("edit"), || {
        nested(f, obj, "edit", |f, _| {
            let id = id(f, "id");
            let row_version = version(f);
            Some(Edit {
                id: id?,
                row_version: row_version?,
            })
        })
    });
    let code = f.trimmed("code", 1, 40);
    let name = f.trimmed("name", 1, 120);
    let active = obj.get("active").and_then(Value::as_bool);
    if active.is_none() {
        f.abort(
            "active",
            format!(
                "Invalid input: expected boolean, received {}",
                received(obj.get("active"))
            ),
        );
    }
    Some(Head {
        edit: edit?,
        code: code?,
        name: name?,
        active: active?,
    })
}

fn weekdays(f: &mut Fields<'_>) -> Option<Vec<i32>> {
    let mut days = Vec::new();
    for (i, item) in f.array("weekdays", 1, 7)?.iter().enumerate() {
        days.push(f.array_int("weekdays", i, item, 1., 7.));
    }
    let mut days = days
        .into_iter()
        .map(|day| i32::try_from(day?).ok())
        .collect::<Option<Vec<_>>>()?;
    days.sort_unstable();
    days.dedup();
    Some(days)
}

fn step<'a>(f: &mut Fields<'a>, _: &'a Body) -> Option<Step> {
    let process_id = id(f, "processId");
    let times = times(f);
    let mut material_ids = Vec::new();
    for (i, item) in f.array("materialIds", 0, 50)?.iter().enumerate() {
        match item.as_str().filter(|raw| is_uuid(raw)).map(parse_id) {
            Some(Ok(id)) => material_ids.push(id),
            _ => f.fail_path(
                vec![Value::from("materialIds"), Value::from(i)],
                "Invalid UUID",
            ),
        }
    }
    Some(Step {
        process_id: process_id?,
        times: times?,
        material_ids,
    })
}

fn master<'a>(f: &mut Fields<'a>, obj: &'a Body, action: &str) -> Option<MasterAction> {
    match action {
        "process" => {
            let head = head(f, obj);
            let times = times(f);
            Some(MasterAction::Process(Process {
                head: head?,
                times: times?,
            }))
        }
        "shift" => {
            let head = head(f, obj);
            let starts_at = clock(f, "startsAt");
            let ends_at = clock(f, "endsAt");
            let break_starts_at = optional(obj.contains_key("breakStartsAt"), || {
                clock(f, "breakStartsAt")
            });
            let break_ends_at =
                optional(obj.contains_key("breakEndsAt"), || clock(f, "breakEndsAt"));
            let weekdays = weekdays(f);
            Some(MasterAction::Shift(Shift {
                head: head?,
                starts_at: starts_at?,
                ends_at: ends_at?,
                break_starts_at: break_starts_at?,
                break_ends_at: break_ends_at?,
                weekdays: weekdays?,
            }))
        }
        "reason" => {
            let head = head(f, obj);
            let kind = f.one_of("kind", &["DEFECT", "STOP"]);
            let loss = optional(obj.contains_key("loss"), || {
                f.one_of("loss", &["PLANNED", "BREAKDOWN", "SETUP", "WAIT"])
            });
            Some(MasterAction::Reason(Reason {
                head: head?,
                kind: kind?,
                loss: loss?,
            }))
        }
        "equipment" => {
            let equipment_id = id(f, "equipmentId");
            let work_center_id = optional_id(f, obj, "workCenterId");
            Some(MasterAction::Equipment(Equipment {
                equipment_id: equipment_id?,
                work_center_id: work_center_id?,
            }))
        }
        "lotRule" => {
            let item_id = id(f, "itemId");
            let row_version = optional(obj.contains_key("rowVersion"), || version(f));
            let prefix = f.trimmed("prefix", 1, 20);
            let period = f.one_of("period", &["DAY", "MONTH", "YEAR"]);
            let digits = int(f, "digits", 2., 6.);
            let shelf_life_days = optional(obj.contains_key("shelfLifeDays"), || {
                int(f, "shelfLifeDays", 1., 36500.)
            });
            Some(MasterAction::LotRule(LotRule {
                item_id: item_id?,
                row_version: row_version?,
                prefix: prefix?,
                period: period?,
                digits: digits?,
                shelf_life_days: shelf_life_days?,
            }))
        }
        "standard" => {
            let routing_id = id(f, "routingId");
            let row_version = optional(obj.contains_key("rowVersion"), || version(f));
            let steps = list(f, "steps", 1, 30, step);
            Some(MasterAction::Standard(Standard {
                routing_id: routing_id?,
                row_version: row_version?,
                steps: steps?,
            }))
        }
        _ => None,
    }
}

fn order<'a>(f: &mut Fields<'a>, obj: &'a Body, action: &str) -> Option<OrderAction> {
    match action {
        "release" => {
            let order_id = id(f, "orderId");
            let due_on = optional(obj.contains_key("dueOn"), || f.iso_date("dueOn"));
            Some(OrderAction::Release {
                order_id: order_id?,
                due_on: due_on?,
            })
        }
        "withdraw" => {
            let order_id = id(f, "orderId");
            let row_version = version(f);
            Some(OrderAction::Withdraw {
                order_id: order_id?,
                row_version: row_version?,
            })
        }
        "void" => {
            let event_id = id(f, "eventId");
            let row_version = version(f);
            let note = f.trimmed("note", 1, 500);
            Some(OrderAction::Void {
                event_id: event_id?,
                row_version: row_version?,
                note: note?,
            })
        }
        "receive" => {
            let order_id = id(f, "orderId");
            let row_version = version(f);
            Some(OrderAction::Receive {
                order_id: order_id?,
                row_version: row_version?,
            })
        }
        _ => None,
    }
}

fn work_action<'a>(f: &mut Fields<'a>, obj: &'a Body, action: &str) -> Option<WorkAction> {
    match action {
        "start" => Some(WorkAction::Start {
            equipment_id: optional_id(f, obj, "equipmentId")?,
        }),
        "resume" => Some(WorkAction::Resume {
            equipment_id: optional_id(f, obj, "equipmentId")?,
        }),
        "feed" => {
            let item_id = id(f, "itemId");
            let lot_code = f.trimmed("lotCode", 1, 60);
            let quantity = positive(f, "quantity");
            Some(WorkAction::Feed {
                item_id: item_id?,
                lot_code: lot_code?,
                quantity: quantity?,
            })
        }
        "report" => {
            let good = amount(f, "good");
            let scrap = amount(f, "scrap");
            let reason_id = optional_id(f, obj, "reasonId");
            Some(WorkAction::Report {
                good: good?,
                scrap: scrap?,
                reason_id: reason_id?,
            })
        }
        "stop" => {
            let reason_id = id(f, "reasonId");
            let note = f.trimmed("note", 0, 500);
            let minutes_ago = optional(obj.contains_key("minutesAgo"), || {
                int(f, "minutesAgo", 0., 20160.)
            });
            Some(WorkAction::Stop {
                reason_id: reason_id?,
                note: note?,
                minutes_ago: minutes_ago?,
            })
        }
        "complete" => Some(WorkAction::Complete),
        _ => None,
    }
}

fn work<'a>(f: &mut Fields<'a>, obj: &'a Body, action: &str) -> Option<Work> {
    let operation_id = id(f, "operationId");
    let row_version = version(f);
    let worker = optional(obj.contains_key("worker"), || f.trimmed("worker", 0, 20));
    let action = work_action(f, obj, action);
    Some(Work {
        operation_id: operation_id?,
        row_version: row_version?,
        worker: worker?.filter(|no| !no.is_empty()),
        action: action?,
    })
}

type Reader<T> = for<'a> fn(&mut Fields<'a>, &'a Body, &str) -> Option<T>;

fn read<T>(body: &Value, actions: &[&str], reader: Reader<T>) -> Result<Command<T>, ApiProblem> {
    let obj = expect_object(body)?;
    let Some(action) = obj
        .get("action")
        .and_then(Value::as_str)
        .filter(|action| actions.contains(action))
    else {
        return Err(validation_problem([(
            vec![Value::from("action")],
            format!(
                "Invalid discriminator value. Expected '{}'",
                actions.join("' | '")
            ),
        )]));
    };
    let mut f = Fields::new(obj);
    let org_id = id(&mut f, "orgId");
    let request_id = f.uuid("requestId");
    let action = reader(&mut f, obj, action);
    f.finish(|| {
        Some(Command {
            org_id: org_id?,
            request_id: request_id?,
            action: action?,
        })
    })
}

pub(super) fn master_command(body: &Value) -> Result<Command<MasterAction>, ApiProblem> {
    read(
        body,
        &[
            "process",
            "shift",
            "reason",
            "equipment",
            "lotRule",
            "standard",
        ],
        master,
    )
}

pub(super) fn order_command(body: &Value) -> Result<Command<OrderAction>, ApiProblem> {
    read(body, &["release", "withdraw", "void", "receive"], order)
}

pub(super) fn work_command(body: &Value) -> Result<Command<Work>, ApiProblem> {
    read(
        body,
        &["start", "resume", "feed", "report", "stop", "complete"],
        work,
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    const ID: &str = "a0000000-0000-4000-8000-000000000001";

    fn paths(problem: &ApiProblem) -> Vec<Value> {
        problem
            .issues
            .iter()
            .flatten()
            .map(|issue| issue["path"].clone())
            .collect()
    }

    #[test]
    fn a_master_command_reports_every_wrong_field() {
        let error = master_command(&json!({
            "action":"shift","orgId":ID,"requestId":"x","edit":{"id":ID},"code":" ","name":"주간",
            "active":"yes","startsAt":"24:00","endsAt":"8:00","weekdays":[1,8],
        }))
        .unwrap_err();
        assert_eq!(
            paths(&error),
            [
                json!(["requestId"]),
                json!(["edit", "rowVersion"]),
                json!(["code"]),
                json!(["active"]),
                json!(["startsAt"]),
                json!(["endsAt"]),
                json!(["weekdays", 1]),
            ]
        );
        for time in ["00:00", "09:30", "23:59"] {
            let body = json!({"action":"shift","orgId":ID,"requestId":ID,"code":"A","name":"주간","active":true,
                "startsAt":time,"endsAt":time,"weekdays":[5,1,5]});
            let MasterAction::Shift(shift) = master_command(&body).unwrap().action else {
                unreachable!()
            };
            assert_eq!(shift.weekdays, [1, 5]);
        }
    }

    #[test]
    fn a_work_command_keeps_only_the_sent_fields_in_its_hash() {
        let body = json!({"action":"report","orgId":ID,"requestId":ID,"operationId":ID,"rowVersion":3,
            "worker":" ","good":"98.5","scrap":"0"});
        let command = work_command(&body).unwrap();
        assert_eq!(
            json!(command),
            json!({"orgId":ID,"requestId":ID,"operationId":ID,"rowVersion":3,"action":"report",
                "good":"98.5","scrap":"0"})
        );
        for (key, value) in [
            ("good", json!("-1")),
            ("scrap", json!("1.1234567")),
            ("rowVersion", json!(0)),
            ("reasonId", json!("")),
        ] {
            let mut wrong = body.clone();
            wrong[key] = value;
            assert_eq!(paths(&work_command(&wrong).unwrap_err()), [json!([key])]);
        }
        let mut unknown = body;
        unknown["action"] = json!("pause");
        assert_eq!(
            paths(&work_command(&unknown).unwrap_err()),
            [json!(["action"])]
        );
    }
}

//! packages/contracts/day-work.ts의 workCommand와 planFields.
use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, js_number, nested, not_object, received},
};
use ax_rules::{attendance::PunchKind, day_work::Plan};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use crate::validation::{check_date, clock, day_offset, is_month, work_date};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ExtraPunch {
    pub time: String,
    pub kind: PunchKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, maximum = 1)]
    pub day_offset: Option<u8>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "lowercase")]
pub(super) enum WorkCommand {
    #[serde(rename_all = "camelCase")]
    Assign {
        #[schema(format=Uuid)]
        id: String,
        employee_no: String,
        plan: Plan,
    },
    Request {
        #[schema(format=Uuid)]
        id: String,
        #[schema(format=Date)]
        day: String,
        reason: String,
        #[schema(min_items = 1, max_items = 12)]
        entries: Vec<ExtraPunch>,
    },
    #[serde(rename_all = "camelCase")]
    Decide {
        employee_no: String,
        #[schema(format=Uuid)]
        id: String,
        approve: bool,
    },
    #[serde(rename_all = "camelCase")]
    Close {
        employee_no: String,
        #[schema(pattern = r"^\d{4}-(0[1-9]|1[0-2])$")]
        month: String,
        #[schema(min_length = 64, max_length = 64)]
        version: String,
    },
}

impl WorkCommand {
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        match object.get("type").and_then(Value::as_str) {
            Some("assign") => {
                let id = f.uuid("id");
                let employee_no = f.sized("employeeNo", 1, 20);
                let plan = nested(&mut f, object, "plan", parse_plan);
                f.strict(&["type", "id", "employeeNo", "plan"]);
                f.finish(|| {
                    Some(Self::Assign {
                        id: id?,
                        employee_no: employee_no?.to_owned(),
                        plan: plan?,
                    })
                })
            }
            Some("request") => {
                let id = f.uuid("id");
                let day = work_date(&mut f, "day");
                let reason = f.trimmed("reason", 1, 500);
                let mut entries = Vec::new();
                if let Some(items) = f.array("entries", 1, 12) {
                    for (index, item) in items.iter().enumerate() {
                        let path = [Value::from("entries"), Value::from(index)];
                        let Some(entry) = item.as_object() else {
                            f.abort_path(path.into(), not_object(Some(item)));
                            continue;
                        };
                        let mut g = Fields::new(entry);
                        let time = clock(&mut g, "time");
                        let kind = g
                            .one_of("kind", &["IN", "BREAK", "RESUME", "OUT"])
                            .and_then(PunchKind::parse);
                        let offset = day_offset(&mut g, entry, "dayOffset");
                        g.strict(&["time", "kind", "dayOffset"]);
                        f.nest(&path, g);
                        if let (Some(time), Some(kind), Some(day_offset)) = (time, kind, offset) {
                            entries.push(ExtraPunch {
                                time,
                                kind,
                                day_offset,
                            });
                        }
                    }
                }
                f.strict(&["type", "id", "day", "reason", "entries"]);
                f.finish(|| {
                    Some(Self::Request {
                        id: id?,
                        day: day?,
                        reason: reason?,
                        entries,
                    })
                })
            }
            Some("decide") => {
                let employee_no = f.sized("employeeNo", 1, 20);
                let id = f.uuid("id");
                let approve = object.get("approve").and_then(Value::as_bool);
                if approve.is_none() {
                    f.abort(
                        "approve",
                        format!(
                            "Invalid input: expected boolean, received {}",
                            received(object.get("approve"))
                        ),
                    );
                }
                f.strict(&["type", "employeeNo", "id", "approve"]);
                f.finish(|| {
                    Some(Self::Decide {
                        employee_no: employee_no?.to_owned(),
                        id: id?,
                        approve: approve?,
                    })
                })
            }
            Some("close") => {
                let employee_no = f.sized("employeeNo", 1, 20);
                let month = f.pattern("month", is_month, r"/^\d{4}-(0[1-9]|1[0-2])$/");
                let version = f.exact("version", 64);
                f.strict(&["type", "employeeNo", "month", "version"]);
                f.finish(|| {
                    Some(Self::Close {
                        employee_no: employee_no?.to_owned(),
                        month: month?,
                        version: version?.to_owned(),
                    })
                })
            }
            _ => {
                f.abort("type","Invalid discriminator value. Expected 'assign' | 'request' | 'decide' | 'close'");
                f.finish(|| None)
            }
        }
    }
}

fn parse_plan(f: &mut Fields<'_>, o: &Map<String, Value>) -> Option<Plan> {
    let from = work_date(f, "from");
    let to = work_date(f, "to");
    let mut weekdays = Vec::new();
    let mut duplicate = false;
    if let Some(items) = f.array("weekdays", 1, 7) {
        for (i, item) in items.iter().enumerate() {
            if let Some(n) = f.array_int("weekdays", i, item, 1.0, 7.0) {
                weekdays.push(u8::try_from(n).ok()?);
            }
            duplicate |= items[..i]
                .iter()
                .any(|other| other.as_f64() == item.as_f64());
        }
    }
    let mut days_off = Vec::new();
    if o.contains_key("daysOff")
        && let Some(days) = f.array("daysOff", 0, 370)
    {
        for (i, item) in days.iter().enumerate() {
            let path = vec![Value::from("daysOff"), Value::from(i)];
            if let Some(day) = item.as_str() {
                check_date(day, |msg| f.fail_path(path.clone(), msg));
                days_off.push(day.to_owned());
            } else {
                f.abort_path(
                    path,
                    format!(
                        "Invalid input: expected string, received {}",
                        received(Some(item))
                    ),
                );
            }
        }
    }
    let start = clock(f, "start");
    let end = clock(f, "end");
    let end_day_offset = day_offset(f, o, "endDayOffset");
    let break_start = if o.get("breakStart") == Some(&Value::Null) {
        None
    } else {
        clock(f, "breakStart")
    };
    let break_start_day_offset = day_offset(f, o, "breakStartDayOffset");
    let break_end = if o.get("breakEnd") == Some(&Value::Null) {
        None
    } else {
        clock(f, "breakEnd")
    };
    let break_end_day_offset = day_offset(f, o, "breakEndDayOffset");
    f.strict(&[
        "from",
        "to",
        "weekdays",
        "daysOff",
        "start",
        "end",
        "endDayOffset",
        "breakStart",
        "breakStartDayOffset",
        "breakEnd",
        "breakEndDayOffset",
    ]);
    if f.aborted() {
        return None;
    }
    let (from, to) = (from?, to?);
    let (end_day_offset, break_start_day_offset, break_end_day_offset) = (
        end_day_offset?,
        break_start_day_offset?,
        break_end_day_offset?,
    );
    // 정규식 오류는 refine을 막지 않는다. JS at()처럼 검사 전 문자열을 숫자로 바꾼다.
    let at = |key: &str, offset: Option<u8>| {
        o.get(key)?.as_str().map(|s| {
            // JS slice에서 제외되는 구분자는 UTF-16 한 단위다. 두 단위 문자는
            // 어느 위치에 오더라도 시 또는 분에 숫자가 아닌 단위가 남는다.
            if s.chars().any(|c| c.len_utf16() > 1) {
                return f64::NAN;
            }
            let hour = js_number(&s.chars().take(2).collect::<String>());
            let minute = js_number(&s.chars().skip(3).collect::<String>());
            f64::from(offset.unwrap_or(0)) * 1440.0 + hour * 60.0 + minute
        })
    };
    let (a, b) = (at("start", None)?, at("end", end_day_offset)?);
    let valid_break = match (
        at("breakStart", break_start_day_offset),
        at("breakEnd", break_end_day_offset),
    ) {
        (None, None) => break_start_day_offset.is_none() && break_end_day_offset.is_none(),
        (Some(x), Some(y)) => a <= x && x < y && y <= b && !(a == x && b == y),
        _ => false,
    };
    if !(from <= to
        && days_off.iter().all(|d| &from <= d && d <= &to)
        && a < b
        && b - a <= 1440.0
        && !duplicate
        && valid_break)
    {
        f.fail_path(Vec::new(), "Invalid input");
    }
    Some(Plan {
        from,
        to,
        weekdays,
        days_off,
        start: start?,
        end: end?,
        end_day_offset,
        break_start,
        break_start_day_offset,
        break_end,
        break_end_day_offset,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn commands_match_zod_including_nested_issues() {
        let vectors: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/time-zod.json")).unwrap();
        for case in vectors["work"].as_array().unwrap() {
            match WorkCommand::parse(&case["input"]) {
                Ok(command) => assert_eq!(
                    serde_json::to_string(&command).unwrap(),
                    case["serialized"],
                    "{case}"
                ),
                Err(problem) => assert_eq!(
                    Value::Array(problem.issues.unwrap().into_vec()),
                    case["issues"],
                    "{case}"
                ),
            }
        }
    }
}

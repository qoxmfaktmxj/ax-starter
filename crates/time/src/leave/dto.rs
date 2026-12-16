//! 휴가 조회와 변경 요청 검증. TS `packages/contracts/leave.ts`.

use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, js_number_value, optional, upper_code, validation_problem},
};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;

use crate::validation::{clock, day_offset};

const DISCRIMINATOR: &str = concat!(
    "Invalid discriminator value. Expected 'createPolicy' | 'grant' | 'carry' | ",
    "'request' | 'approve' | 'reject' | 'cancel'"
);

#[derive(Debug)]
pub struct LeaveQuery {
    pub(super) year: Option<i32>,
    pub(super) employee: String,
    pub(super) employee_id: Option<String>,
    pub(super) manage: bool,
}

impl LeaveQuery {
    /// Object.fromEntries와 같이 중복 키는 마지막 값을 쓰고, leaveQuery는 모르는 키를 버린다.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object = search_params(query);
        let mut f = Fields::new(&object);
        let year = optional(object.contains_key("year"), || {
            let n = js_number_value(object.get("year"));
            let year = f.checked_int("year", n, 2000.0, Some(2100.0))?;
            i32::try_from(year).ok()
        });
        let employee = if object.contains_key("employee") {
            f.trimmed("employee", 0, 80)
        } else {
            Some(String::new())
        };
        let employee_id = f.optional_uuid("employeeId");
        let view = if object.contains_key("view") {
            f.one_of("view", &["self", "manage"])
        } else {
            Some("self")
        };
        f.finish(|| {
            Some(Self {
                year: year?,
                employee: employee?,
                employee_id: employee_id?,
                manage: view? == "manage",
            })
        })
    }
}

// action 다음의 필드 순서, 대소문자가 보존된 UUID, 생략된 익일 여부가 멱등 해시의 입력이다.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum LeaveCommand {
    #[serde(rename_all = "camelCase")]
    CreatePolicy {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(minimum = 2000, maximum = 2100)]
        year: i64,
        #[schema(min_length = 1, max_length = 20, pattern = "^[A-Za-z0-9_-]+$")]
        code: String,
        #[schema(min_length = 1, max_length = 50)]
        name: String,
        #[schema(minimum = 1, maximum = 720)]
        unit: i64,
    },
    #[serde(rename_all = "camelCase")]
    Grant {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        policy_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(minimum = 1, maximum = 525600)]
        minutes: i64,
    },
    #[serde(rename_all = "camelCase")]
    Carry {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(format = Uuid)]
        source_policy_id: String,
        #[schema(format = Uuid)]
        target_policy_id: String,
        #[schema(minimum = 1, maximum = 525600)]
        minutes: i64,
        #[schema(minimum = 1, maximum = 525600)]
        limit_minutes: i64,
        #[schema(format = Date)]
        valid_through: String,
    },
    #[serde(rename_all = "camelCase")]
    Request {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        policy_id: String,
        #[schema(format = Date)]
        date: String,
        #[schema(pattern = "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
        start: String,
        #[schema(pattern = "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
        end: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, minimum = 0, maximum = 1)]
        start_day_offset: Option<u8>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, minimum = 0, maximum = 1)]
        end_day_offset: Option<u8>,
        #[schema(min_length = 1, max_length = 300)]
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Approve {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        leave_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename_all = "camelCase")]
    Reject {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        leave_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        leave_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

impl LeaveCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        match object.get("action").and_then(Value::as_str) {
            Some("createPolicy") => {
                let year = f.int("year", 2000.0, Some(2100.0));
                let code = upper_code(&mut f, object, "code");
                let name = f.trimmed("name", 1, 50);
                let unit = f.int("unit", 1.0, Some(720.0));
                f.strict(&["action", "requestId", "year", "code", "name", "unit"]);
                f.finish(|| {
                    Some(Self::CreatePolicy {
                        request_id: request_id?,
                        year: year?,
                        code: code?,
                        name: name?,
                        unit: unit?,
                    })
                })
            }
            Some("grant") => {
                let policy_id = f.uuid("policyId");
                let employee_id = f.uuid("employeeId");
                let minutes = f.int("minutes", 1.0, Some(525600.0));
                f.strict(&["action", "requestId", "policyId", "employeeId", "minutes"]);
                f.finish(|| {
                    Some(Self::Grant {
                        request_id: request_id?,
                        policy_id: policy_id?,
                        employee_id: employee_id?,
                        minutes: minutes?,
                    })
                })
            }
            Some("carry") => {
                let employee_id = f.uuid("employeeId");
                let source_policy_id = f.uuid("sourcePolicyId");
                let target_policy_id = f.uuid("targetPolicyId");
                let minutes = f.int("minutes", 1.0, Some(525600.0));
                let limit_minutes = f.int("limitMinutes", 1.0, Some(525600.0));
                let valid_through = f.iso_date("validThrough");
                f.strict(&[
                    "action",
                    "requestId",
                    "employeeId",
                    "sourcePolicyId",
                    "targetPolicyId",
                    "minutes",
                    "limitMinutes",
                    "validThrough",
                ]);
                f.finish(|| {
                    Some(Self::Carry {
                        request_id: request_id?,
                        employee_id: employee_id?,
                        source_policy_id: source_policy_id?,
                        target_policy_id: target_policy_id?,
                        minutes: minutes?,
                        limit_minutes: limit_minutes?,
                        valid_through: valid_through?,
                    })
                })
            }
            Some("request") => {
                let policy_id = f.uuid("policyId");
                let date = f.iso_date("date");
                let start = clock(&mut f, "start");
                let end = clock(&mut f, "end");
                let start_day_offset = day_offset(&mut f, object, "startDayOffset");
                let end_day_offset = day_offset(&mut f, object, "endDayOffset");
                let reason = f.trimmed("reason", 1, 300);
                f.strict(&[
                    "action",
                    "requestId",
                    "policyId",
                    "date",
                    "start",
                    "end",
                    "startDayOffset",
                    "endDayOffset",
                    "reason",
                ]);
                f.finish(|| {
                    Some(Self::Request {
                        request_id: request_id?,
                        policy_id: policy_id?,
                        date: date?,
                        start: start?,
                        end: end?,
                        start_day_offset: start_day_offset?,
                        end_day_offset: end_day_offset?,
                        reason: reason?,
                    })
                })
            }
            Some(action @ ("approve" | "reject" | "cancel")) => {
                let leave_id = f.uuid("leaveId");
                let row_version = f.positive("rowVersion", None);
                f.strict(&["action", "requestId", "leaveId", "rowVersion"]);
                f.finish(|| {
                    let (request_id, leave_id, row_version) =
                        (request_id?, leave_id?, row_version?);
                    Some(match action {
                        "approve" => Self::Approve {
                            request_id,
                            leave_id,
                            row_version,
                        },
                        "reject" => Self::Reject {
                            request_id,
                            leave_id,
                            row_version,
                        },
                        _ => Self::Cancel {
                            request_id,
                            leave_id,
                            row_version,
                        },
                    })
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("action")],
                DISCRIMINATOR.to_owned(),
            )])),
        }
    }

    pub fn action(&self) -> &'static str {
        match self {
            Self::CreatePolicy { .. } => "createPolicy",
            Self::Grant { .. } => "grant",
            Self::Carry { .. } => "carry",
            Self::Request { .. } => "request",
            Self::Approve { .. } => "approve",
            Self::Reject { .. } => "reject",
            Self::Cancel { .. } => "cancel",
        }
    }

    pub fn request_id(&self) -> &str {
        match self {
            Self::CreatePolicy { request_id, .. }
            | Self::Grant { request_id, .. }
            | Self::Carry { request_id, .. }
            | Self::Request { request_id, .. }
            | Self::Approve { request_id, .. }
            | Self::Reject { request_id, .. }
            | Self::Cancel { request_id, .. } => request_id,
        }
    }

    pub fn hash_input(&self) -> Value {
        // 문자열과 정수로만 구성된 DTO다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::{LeaveCommand, LeaveQuery};
    use ax_kernel::command;
    use serde_json::{Value, json};

    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/leave.json"
        ))
        .unwrap();
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == "leave.change")
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 9);
        for case in cases {
            let cmd = LeaveCommand::parse(&case["body"]).unwrap();
            let input = cmd.hash_input();
            assert_eq!(input["action"], cmd.action());
            assert_eq!(input["requestId"], cmd.request_id());
            assert_eq!(
                command::stringify(&input),
                case["serialized"],
                "{}",
                case["name"]
            );
            assert_eq!(command::digest(&input), case["sha256"], "{}", case["name"]);
        }
    }

    #[test]
    fn query_defaults_and_duplicates_match_zod() {
        let query = LeaveQuery::parse(Some("year=bad&year=0x7ea&unknown=1")).unwrap();
        assert_eq!(query.year, Some(2026));
        assert!(query.employee.is_empty() && query.employee_id.is_none() && !query.manage);
        let query = LeaveQuery::parse(Some("employee=+Kim+&view=manage")).unwrap();
        assert_eq!(query.employee, "Kim");
        assert!(query.manage);
    }

    #[test]
    fn invalid_action_stops_before_field_checks() {
        let err = LeaveCommand::parse(&json!({"action":"other","extra":1})).unwrap_err();
        let issues = err.issues.unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["path"], json!(["action"]));
    }

    #[test]
    fn invalid_fields_keep_shape_order_and_reject_null_offsets() {
        let err = LeaveCommand::parse(&json!({
            "action":"request", "start":"24:00","end":"12:60", "date":"2026-02-29",
            "startDayOffset":null,"endDayOffset":2,"reason":" ","unknown":true
        }))
        .unwrap_err();
        let issues = err.issues.unwrap();
        assert_eq!(
            Value::Array(issues.iter().map(|issue| issue["path"].clone()).collect()),
            json!([
                ["requestId"],
                ["policyId"],
                ["date"],
                ["start"],
                ["end"],
                ["startDayOffset"],
                ["endDayOffset"],
                ["reason"],
                []
            ])
        );
        assert_eq!(issues[5]["message"], "Invalid input");
    }
}

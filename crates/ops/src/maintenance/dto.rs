//! TS maintenanceCommand.parse의 필드 순서, 생략 및 오류 경로를 보존한다.
use ax_kernel::{
    ApiProblem,
    http::search_param,
    validate::{Fields, expect_object, is_uuid, validation_problem},
};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;

pub(super) fn selection(query: Option<&str>) -> Result<Option<String>, ApiProblem> {
    let org = search_param(query, "orgId");
    if org.as_deref().is_some_and(|s| !is_uuid(s)) {
        return Err(validation_problem([(vec![], "Invalid UUID".to_owned())]));
    }
    Ok(org)
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MaintenanceCommand {
    #[schema(format = Uuid)]
    pub org_id: String,
    #[schema(format = Uuid)]
    pub request_id: String,
    #[serde(flatten)]
    pub input: MaintenanceInput,
}

// 상태 전이는 ticketId와 rowVersion이 action보다 먼저 해시에 들어간다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(untagged)]
pub(super) enum MaintenanceInput {
    Create(MaintenanceCreate),
    #[serde(rename_all = "camelCase")]
    Transition {
        #[schema(format = Uuid)]
        ticket_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[serde(flatten)]
        action: MaintenanceTransition,
    },
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(super) enum MaintenanceCreate {
    #[serde(rename_all = "camelCase")]
    Equipment {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
        #[schema(min_length = 1, max_length = 120)]
        location: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(nullable = false, format = Uuid)]
        asset_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Plan {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format = Uuid)]
        equipment_id: String,
        #[schema(min_length = 1, max_length = 120)]
        title: String,
        #[schema(format = Date)]
        due_date: String,
        #[schema(minimum = 1, maximum = 3650)]
        interval_days: i32,
    },
    #[serde(rename_all = "camelCase")]
    Schedule {
        #[schema(format = Uuid)]
        plan_id: String,
        #[schema(format = Date)]
        due_date: String,
    },
    #[serde(rename_all = "camelCase")]
    Request {
        #[schema(min_length = 1, max_length = 40)]
        code: String,
        #[schema(format = Uuid)]
        equipment_id: String,
        #[schema(pattern = "^(INTERNAL|CUSTOMER)$")]
        source: String,
        #[schema(min_length = 1, max_length = 120)]
        requester: String,
        #[schema(min_length = 1, max_length = 120)]
        title: String,
        #[schema(min_length = 1, max_length = 500)]
        description: String,
    },
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(super) enum MaintenanceTransition {
    #[serde(rename_all = "camelCase")]
    Assign {
        #[schema(format = Uuid)]
        assignee_id: String,
    },
    Start,
    Log {
        #[schema(min_length = 1, max_length = 500)]
        note: String,
        #[schema(minimum = 1, maximum = 1440)]
        minutes: i32,
    },
    Close {
        #[schema(min_length = 1, max_length = 500)]
        note: String,
    },
}

const DISCRIMINATOR: &str = concat!(
    "Invalid discriminator value. Expected 'equipment' | 'plan' | 'schedule' | 'request' | ",
    "'assign' | 'start' | 'log' | 'close'"
);

impl MaintenanceCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let org_id = f.uuid("orgId");
        let request_id = f.uuid("requestId");
        let action = obj.get("action").and_then(Value::as_str);
        let input = match action {
            Some("equipment") => {
                let code = f.trimmed("code", 1, 40);
                let name = f.trimmed("name", 1, 120);
                let location = f.trimmed("location", 1, 120);
                let asset_id = f.optional_uuid("assetId");
                f.finish(|| {
                    Some(MaintenanceInput::Create(MaintenanceCreate::Equipment {
                        code: code?,
                        name: name?,
                        location: location?,
                        asset_id: asset_id?,
                    }))
                })?
            }
            Some("plan") => {
                let code = f.trimmed("code", 1, 40);
                let equipment_id = f.uuid("equipmentId");
                let title = f.trimmed("title", 1, 120);
                let due_date = f.iso_date("dueDate");
                let interval_days = f.int("intervalDays", 1., Some(3650.));
                f.finish(|| {
                    Some(MaintenanceInput::Create(MaintenanceCreate::Plan {
                        code: code?,
                        equipment_id: equipment_id?,
                        title: title?,
                        due_date: due_date?,
                        interval_days: i32::try_from(interval_days?).ok()?,
                    }))
                })?
            }
            Some("schedule") => {
                let plan_id = f.uuid("planId");
                let due_date = f.iso_date("dueDate");
                f.finish(|| {
                    Some(MaintenanceInput::Create(MaintenanceCreate::Schedule {
                        plan_id: plan_id?,
                        due_date: due_date?,
                    }))
                })?
            }
            Some("request") => {
                let code = f.trimmed("code", 1, 40);
                let equipment_id = f.uuid("equipmentId");
                let source = f.one_of("source", &["INTERNAL", "CUSTOMER"]);
                let requester = f.trimmed("requester", 1, 120);
                let title = f.trimmed("title", 1, 120);
                let description = f.trimmed("description", 1, 500);
                f.finish(|| {
                    Some(MaintenanceInput::Create(MaintenanceCreate::Request {
                        code: code?,
                        equipment_id: equipment_id?,
                        source: source?.to_owned(),
                        requester: requester?,
                        title: title?,
                        description: description?,
                    }))
                })?
            }
            Some(action @ ("assign" | "start" | "log" | "close")) => {
                let ticket_id = f.uuid("ticketId");
                let row_version = f.positive("rowVersion", None);
                let change = match action {
                    "assign" => f
                        .uuid("assigneeId")
                        .map(|assignee_id| MaintenanceTransition::Assign { assignee_id }),
                    "start" => Some(MaintenanceTransition::Start),
                    "log" => {
                        let note = f.trimmed("note", 1, 500);
                        let minutes = f
                            .int("minutes", 1., Some(1440.))
                            .and_then(|v| i32::try_from(v).ok());
                        note.zip(minutes)
                            .map(|(note, minutes)| MaintenanceTransition::Log { note, minutes })
                    }
                    _ => f
                        .trimmed("note", 1, 500)
                        .map(|note| MaintenanceTransition::Close { note }),
                };
                f.finish(|| {
                    Some(MaintenanceInput::Transition {
                        ticket_id: ticket_id?,
                        row_version: row_version?,
                        action: change?,
                    })
                })?
            }
            _ => {
                return Err(validation_problem([(
                    vec![Value::from("action")],
                    DISCRIMINATOR.to_owned(),
                )]));
            }
        };
        Ok(Self {
            org_id: org_id.ok_or_else(ApiProblem::internal)?,
            request_id: request_id.ok_or_else(ApiProblem::internal)?,
            input,
        })
    }

    pub fn name(&self) -> &'static str {
        match &self.input {
            MaintenanceInput::Create(action) => match action {
                MaintenanceCreate::Equipment { .. } => "equipment",
                MaintenanceCreate::Plan { .. } => "plan",
                MaintenanceCreate::Schedule { .. } => "schedule",
                MaintenanceCreate::Request { .. } => "request",
            },
            MaintenanceInput::Transition { action, .. } => match action {
                MaintenanceTransition::Assign { .. } => "assign",
                MaintenanceTransition::Start => "start",
                MaintenanceTransition::Log { .. } => "log",
                MaintenanceTransition::Close { .. } => "close",
            },
        }
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hash_inputs_match_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/maintenance.json"
        ))
        .unwrap();
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 8);
        let mut count = 0;
        for op in operations {
            for case in op["cases"].as_array().unwrap() {
                let cmd = MaintenanceCommand::parse(&case["body"]).unwrap();
                let input = cmd.hash_input();
                assert_eq!(op["operation"], format!("maintenance.{}", cmd.name()));
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(command::digest(&input), case["sha256"], "{}", case["name"]);
                count += 1;
            }
        }
        assert_eq!(count, 9);
    }

    #[test]
    fn action_discriminator_precedes_fields_and_transition_errors_follow_the_schema() {
        let invalid = MaintenanceCommand::parse(&json!({"action":"invalid"})).unwrap_err();
        let issues = invalid.issues.unwrap();
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["path"], json!(["action"]));
        let invalid =
            MaintenanceCommand::parse(&json!({"action":"log","rowVersion":0,"minutes":1.5}))
                .unwrap_err();
        assert_eq!(
            invalid
                .issues
                .unwrap()
                .iter()
                .map(|i| i["path"][0].clone())
                .collect::<Vec<_>>(),
            [
                "orgId",
                "requestId",
                "ticketId",
                "rowVersion",
                "note",
                "minutes"
            ]
        );
    }

    #[test]
    fn org_query_uses_first_value_and_root_uuid_error() {
        assert!(selection(None).unwrap().is_none());
        let error = selection(Some(
            "orgId=wrong&orgId=a0000000-0000-4000-8000-000000000001",
        ))
        .unwrap_err();
        assert_eq!(
            error.issues.unwrap()[0],
            json!({"path":[],"message":"Invalid UUID"})
        );
    }
}

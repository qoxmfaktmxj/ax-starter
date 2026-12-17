use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, js_number_value, received, upper_code, validation_problem},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

pub(super) struct Query {
    pub employee: String,
    pub case_id: Option<String>,
    pub page: i64,
}
impl Query {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let employee = if obj.contains_key("employee") {
            f.trimmed("employee", 0, 80)
        } else {
            Some(String::new())
        };
        let case_id = f.optional_uuid("caseId");
        let page = if obj.contains_key("page") {
            f.checked_int("page", js_number_value(obj.get("page")), 1., Some(10000.))
        } else {
            Some(1)
        };
        f.finish(|| {
            Some(Self {
                employee: employee?,
                case_id: case_id?,
                page: page?,
            })
        })
    }
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub(super) struct RetirementItem {
    pub id: Uuid,
    pub code: String,
    pub title: String,
    pub required: bool,
}
#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RetirementCheck {
    #[serde(flatten)]
    pub item: RetirementItem,
    #[schema(required)]
    pub checked_by: Option<Uuid>,
    #[schema(required,format=DateTime)]
    pub checked_at: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase")]
pub(super) enum RetirementCommand {
    #[serde(rename_all = "camelCase")]
    CreateItem {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(min_length = 1, max_length = 20, pattern = "^[A-Za-z0-9_-]+$")]
        code: String,
        #[schema(min_length = 1, max_length = 100)]
        title: String,
        required: bool,
    },
    #[serde(rename_all = "camelCase")]
    CreateCase {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        employee_id: String,
        #[schema(format=Date)]
        date: String,
        #[schema(min_length = 1, max_length = 300)]
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    CheckItem {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        case_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format=Uuid)]
        item_id: String,
        checked: bool,
    },
    #[serde(rename_all = "camelCase")]
    Confirm {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        case_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format=Uuid)]
        request_id: String,
        #[schema(format=Uuid)]
        case_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

fn boolean(f: &mut Fields<'_>, obj: &Map<String, Value>, key: &str) -> Option<bool> {
    match obj.get(key) {
        Some(Value::Bool(value)) => Some(*value),
        other => {
            f.abort(
                key,
                format!(
                    "Invalid input: expected boolean, received {}",
                    received(other)
                ),
            );
            None
        }
    }
}

impl RetirementCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        match body["action"].as_str() {
            Some("createItem") => {
                let code = upper_code(&mut f, obj, "code");
                let title = f.trimmed("title", 1, 100);
                let required = boolean(&mut f, obj, "required");
                f.strict(&["action", "requestId", "code", "title", "required"]);
                f.finish(|| {
                    Some(Self::CreateItem {
                        request_id: request_id?,
                        code: code?,
                        title: title?,
                        required: required?,
                    })
                })
            }
            Some("createCase") => {
                let employee_id = f.uuid("employeeId");
                let date = f.iso_date("date");
                let reason = f.trimmed("reason", 1, 300);
                f.strict(&["action", "requestId", "employeeId", "date", "reason"]);
                f.finish(|| {
                    Some(Self::CreateCase {
                        request_id: request_id?,
                        employee_id: employee_id?,
                        date: date?,
                        reason: reason?,
                    })
                })
            }
            Some(action @ ("checkItem" | "confirm" | "cancel")) => {
                let case_id = f.uuid("caseId");
                let row_version = f.int("rowVersion", 1., None);
                if action == "checkItem" {
                    let item_id = f.uuid("itemId");
                    let checked = boolean(&mut f, obj, "checked");
                    f.strict(&["action", "requestId", "caseId", "rowVersion", "itemId", "checked"]);
                    return f.finish(|| {
                        Some(Self::CheckItem {
                            request_id: request_id?,
                            case_id: case_id?,
                            row_version: row_version?,
                            item_id: item_id?,
                            checked: checked?,
                        })
                    });
                }
                f.strict(&["action", "requestId", "caseId", "rowVersion"]);
                f.finish(|| {
                    Some(if action == "confirm" {
                        Self::Confirm {
                            request_id: request_id?,
                            case_id: case_id?,
                            row_version: row_version?,
                        }
                    } else {
                        Self::Cancel {
                            request_id: request_id?,
                            case_id: case_id?,
                            row_version: row_version?,
                        }
                    })
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("action")],
                "Invalid discriminator value. Expected 'createItem' | 'createCase' | 'checkItem' | 'confirm' | 'cancel'".to_owned(),
            )])),
        }
    }
    pub fn action(&self) -> (&'static str, &str) {
        match self {
            Self::CreateItem { request_id, .. } => ("retirement.createItem", request_id),
            Self::CreateCase { request_id, .. } => ("retirement.createCase", request_id),
            Self::CheckItem { request_id, .. } => ("retirement.checkItem", request_id),
            Self::Confirm { request_id, .. } => ("retirement.confirm", request_id),
            Self::Cancel { request_id, .. } => ("retirement.cancel", request_id),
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
    fn hashes_match_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/retirement.json"
        ))
        .unwrap();
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == "retirement.change")
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 5);
        for case in cases {
            let cmd = RetirementCommand::parse(&case["body"]).unwrap();
            let input = cmd.hash_input();
            assert_eq!(input["requestId"], cmd.action().1);
            assert_eq!(command::stringify(&input), case["serialized"]);
            assert_eq!(command::digest(&input), case["sha256"]);
        }
    }
}

use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, not_object, received},
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum PolicyKind {
    Education,
    Purchase,
}

impl PolicyKind {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Education => "education",
            Self::Purchase => "purchase",
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum PolicySource {
    OrgManagerOfApplicant,
    NamedEmployee,
}

// 단계의 label, source, employeeId 순서가 발행 명령 해시에 들어간다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PolicyStep {
    #[schema(min_length = 1, max_length = 60)]
    pub label: String,
    pub source: PolicySource,
    #[schema(required, format = Uuid)]
    pub employee_id: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(super) struct PolicyView {
    pub kind: PolicyKind,
    #[schema(minimum = 0)]
    pub revision: i64,
    pub steps: Vec<PolicyStep>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PublishPolicy {
    #[serde(flatten)]
    pub edit: PolicyEdit,
    #[schema(format = Uuid)]
    pub request_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PreviewPolicy {
    #[serde(flatten)]
    pub edit: PolicyEdit,
    #[schema(format = Uuid)]
    pub applicant_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub(super) struct PolicyEdit {
    pub kind: PolicyKind,
    #[schema(minimum = 0)]
    pub revision: i64,
    #[schema(min_items = 1, max_items = 20)]
    pub steps: Vec<PolicyStep>,
}

fn step(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<PolicyStep> {
    let source = match obj.get("source").and_then(Value::as_str) {
        Some("ORG_MANAGER_OF_APPLICANT") => PolicySource::OrgManagerOfApplicant,
        Some("NAMED_EMPLOYEE") => PolicySource::NamedEmployee,
        _ => {
            f.abort("source", "Invalid discriminator value. Expected 'ORG_MANAGER_OF_APPLICANT' | 'NAMED_EMPLOYEE'");
            return None;
        }
    };
    let label = f.trimmed("label", 1, 60);
    let employee_id = match source {
        PolicySource::OrgManagerOfApplicant => {
            let id = obj.get("employeeId");
            if id != Some(&Value::Null) {
                f.abort(
                    "employeeId",
                    format!("Invalid input: expected null, received {}", received(id)),
                );
            }
            None
        }
        PolicySource::NamedEmployee => f.uuid("employeeId"),
    };
    f.strict(&["label", "source", "employeeId"]);
    Some(PolicyStep {
        label: label?,
        source,
        employee_id,
    })
}

impl PolicyStep {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let value = step(&mut f, obj);
        f.finish(|| value)
    }
}

fn parse(body: &Value, key: &str) -> Result<(PolicyEdit, String), ApiProblem> {
    let obj = expect_object(body)?;
    let mut f = Fields::new(obj);
    let kind = match f.one_of("kind", &["education", "purchase"]) {
        Some("education") => Some(PolicyKind::Education),
        Some("purchase") => Some(PolicyKind::Purchase),
        _ => None,
    };
    let revision = f.int("revision", 0., None);
    let mut steps = Vec::new();
    if let Some(items) = f.array("steps", 1, 20) {
        for (i, item) in items.iter().enumerate() {
            let prefix = [Value::from("steps"), Value::from(i)];
            let Some(row) = item.as_object() else {
                f.abort_path(prefix.to_vec(), not_object(Some(item)));
                continue;
            };
            let mut fields = Fields::new(row);
            if let Some(value) = step(&mut fields, row) {
                steps.push(value);
            }
            f.nest(&prefix, fields);
        }
    }
    let id = f.uuid(key);
    f.strict(&["kind", "revision", "steps", key]);
    f.finish(|| {
        Some((
            PolicyEdit {
                kind: kind?,
                revision: revision?,
                steps,
            },
            id?,
        ))
    })
}

impl PublishPolicy {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let (edit, request_id) = parse(body, "requestId")?;
        Ok(Self { edit, request_id })
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

impl PreviewPolicy {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let (edit, applicant_id) = parse(body, "applicantId")?;
        Ok(Self { edit, applicant_id })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/approvals.json"
        ))
        .unwrap();
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == "policy.publish")
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let input = PublishPolicy::parse(&case["body"]).unwrap().hash_input();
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
    fn preview_reports_nested_zod_errors_in_input_order() {
        let error = PreviewPolicy::parse(&json!({
            "kind":"education","revision":0,"steps":[
                null,{"source":"unknown"},
                {"label":" ","source":"ORG_MANAGER_OF_APPLICANT","extra":1},
                {"label":"검토","source":"NAMED_EMPLOYEE","employeeId":null}
            ]
        }))
        .unwrap_err();
        let issues = error.issues.unwrap();
        assert_eq!(
            issues
                .iter()
                .map(|issue| issue["path"].clone())
                .collect::<Vec<_>>(),
            json!([
                ["steps", 0],
                ["steps", 1, "source"],
                ["steps", 2, "label"],
                ["steps", 2, "employeeId"],
                ["steps", 2],
                ["steps", 3, "employeeId"],
                ["applicantId"]
            ])
            .as_array()
            .unwrap()
            .as_slice()
        );
        assert_eq!(
            issues[3]["message"],
            "Invalid input: expected null, received undefined"
        );
    }
}

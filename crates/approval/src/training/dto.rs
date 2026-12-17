//! TS training.ts, required-training.ts의 safeParse 계약과 요청 해시.
use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, js_number_value},
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use utoipa::ToSchema;

pub(super) struct RequiredQuery {
    pub rule: Option<String>,
    pub page: i64,
}

impl RequiredQuery {
    pub fn parse(raw: Option<&str>) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("교육 기준과 페이지를 확인하세요.");
        let obj = search_params(raw);
        let mut f = Fields::new(&obj);
        let rule = f.optional_uuid("rule").ok_or_else(invalid)?;
        let page = if obj.contains_key("page") {
            f.checked_int("page", js_number_value(obj.get("page")), 1., Some(100000.))
                .ok_or_else(invalid)?
        } else {
            1
        };
        Ok(Self { rule, page })
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrainingCourseCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(required, format = Uuid)]
    pub id: Option<String>,
    #[schema(required, minimum = 1)]
    pub row_version: Option<i64>,
    #[schema(pattern = "^[A-Z0-9_-]{1,20}$")]
    pub code: String,
    #[schema(min_length = 1, max_length = 100)]
    pub name: String,
    pub active: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrainingOfferingCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(required, format = Uuid)]
    pub id: Option<String>,
    #[schema(required, minimum = 1)]
    pub row_version: Option<i64>,
    #[schema(format = Uuid)]
    pub course_id: String,
    #[schema(pattern = "^[A-Z0-9_-]{1,20}$")]
    pub code: String,
    #[schema(format = Date)]
    pub enroll_from: String,
    #[schema(format = Date)]
    pub enroll_through: String,
    #[schema(format = Date)]
    pub starts_on: String,
    #[schema(format = Date)]
    pub ends_on: String,
    #[schema(minimum = 1, maximum = 10000)]
    pub capacity: i32,
    pub open: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PublishTrainingRequirement {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub org_id: String,
    #[schema(format = Uuid)]
    pub course_id: String,
    #[schema(format = Date)]
    pub due_on: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompleteTrainingTarget {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(format = Uuid)]
    pub target_id: String,
    #[schema(format = Date)]
    pub completed_on: String,
    #[schema(min_length = 1, max_length = 120)]
    pub evidence: String,
}

// 생성 시 두 키를 모두 명시하고 null을 보내야 한다.
fn revision(f: &mut Fields<'_>, obj: &Map<String, Value>) -> Option<(Option<String>, Option<i64>)> {
    if obj.get("id")?.is_null() && obj.get("rowVersion")?.is_null() {
        Some((None, None))
    } else {
        Some((Some(f.uuid("id")?), Some(f.positive("rowVersion", None)?)))
    }
}

fn code(f: &mut Fields<'_>) -> Option<String> {
    f.trimmed("code", 1, 20).filter(|s| {
        s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
    })
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Command {
    Course(TrainingCourseCommand),
    Offering(TrainingOfferingCommand),
    Assign(PublishTrainingRequirement),
    Complete(CompleteTrainingTarget),
}

impl Command {
    pub fn course(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("교육 과정 코드와 이름을 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        f.strict(&["requestId", "id", "rowVersion", "code", "name", "active"]);
        let (id, row_version) = revision(&mut f, obj).ok_or_else(invalid)?;
        let cmd = TrainingCourseCommand {
            request_id: f.uuid("requestId").ok_or_else(invalid)?,
            id,
            row_version,
            code: code(&mut f).ok_or_else(invalid)?,
            name: f.trimmed("name", 1, 100).ok_or_else(invalid)?,
            active: body["active"].as_bool().ok_or_else(invalid)?,
        };
        if f.failed() {
            return Err(invalid());
        }
        Ok(Self::Course(cmd))
    }

    pub fn offering(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("모집 기간, 교육 일정, 정원을 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        f.strict(&[
            "requestId",
            "id",
            "rowVersion",
            "courseId",
            "code",
            "enrollFrom",
            "enrollThrough",
            "startsOn",
            "endsOn",
            "capacity",
            "open",
        ]);
        let (id, row_version) = revision(&mut f, obj).ok_or_else(invalid)?;
        let cmd = TrainingOfferingCommand {
            request_id: f.uuid("requestId").ok_or_else(invalid)?,
            id,
            row_version,
            course_id: f.uuid("courseId").ok_or_else(invalid)?,
            code: code(&mut f).ok_or_else(invalid)?,
            enroll_from: f.iso_date("enrollFrom").ok_or_else(invalid)?,
            enroll_through: f.iso_date("enrollThrough").ok_or_else(invalid)?,
            starts_on: f.iso_date("startsOn").ok_or_else(invalid)?,
            ends_on: f.iso_date("endsOn").ok_or_else(invalid)?,
            capacity: i32::try_from(f.int("capacity", 1., Some(10000.)).ok_or_else(invalid)?)
                .map_err(|_| invalid())?,
            open: body["open"].as_bool().ok_or_else(invalid)?,
        };
        if f.failed()
            || cmd.enroll_from > cmd.enroll_through
            || cmd.enroll_through > cmd.starts_on
            || cmd.starts_on > cmd.ends_on
        {
            return Err(invalid());
        }
        Ok(Self::Offering(cmd))
    }

    pub fn assign(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("과정, 대상 조직과 이수 기한을 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        f.strict(&["requestId", "orgId", "courseId", "dueOn"]);
        if f.failed() {
            return Err(invalid());
        }
        Ok(Self::Assign(PublishTrainingRequirement {
            request_id: f.uuid("requestId").ok_or_else(invalid)?,
            org_id: f.uuid("orgId").ok_or_else(invalid)?,
            course_id: f.uuid("courseId").ok_or_else(invalid)?,
            due_on: f.iso_date("dueOn").ok_or_else(invalid)?,
        }))
    }

    pub fn complete(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("이수일과 수료 근거를 확인하세요.");
        let obj = body.as_object().ok_or_else(invalid)?;
        let mut f = Fields::new(obj);
        f.strict(&["requestId", "targetId", "completedOn", "evidence"]);
        if f.failed() {
            return Err(invalid());
        }
        Ok(Self::Complete(CompleteTrainingTarget {
            request_id: f.uuid("requestId").ok_or_else(invalid)?,
            target_id: f.uuid("targetId").ok_or_else(invalid)?,
            completed_on: f.iso_date("completedOn").ok_or_else(invalid)?,
            evidence: f.trimmed("evidence", 1, 120).ok_or_else(invalid)?,
        }))
    }

    pub fn hash_input(&self) -> Value {
        json!(self)
    }

    pub fn audit(&self) -> (&'static str, &str, &'static [&'static str]) {
        match self {
            Self::Course(c) => (
                "training.course.save",
                &c.request_id,
                &["code", "name", "active"],
            ),
            Self::Offering(c) => (
                "training.offering.save",
                &c.request_id,
                &[
                    "courseId",
                    "code",
                    "enrollFrom",
                    "enrollThrough",
                    "startsOn",
                    "endsOn",
                    "capacity",
                    "open",
                ],
            ),
            Self::Assign(c) => (
                "training.requirement.assign",
                &c.request_id,
                &["courseId", "orgId", "dueOn", "employeeId"],
            ),
            Self::Complete(c) => (
                "training.target.complete",
                &c.request_id,
                &["completedOn", "evidence", "recordedBy"],
            ),
        }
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
            "../../../kernel/tests/fixtures/command-vectors/training.json"
        ))
        .unwrap();
        let mut count = 0;
        for op in fixture["operations"].as_array().unwrap() {
            let operation = op["operation"].as_str().unwrap();
            for case in op["cases"].as_array().unwrap() {
                let body = &case["body"];
                let cmd = match operation {
                    "training.course.save" => Command::course(body),
                    "training.offering.save" => Command::offering(body),
                    "training.requirement.assign" => Command::assign(body),
                    "training.target.complete" => Command::complete(body),
                    _ => panic!("알 수 없는 교육 명령 {operation}"),
                }
                .unwrap();
                assert_eq!(cmd.audit().0, operation);
                let input = cmd.hash_input();
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{operation}"
                );
                assert_eq!(command::digest(&input), case["sha256"], "{operation}");
                count += 1;
            }
        }
        assert_eq!(count, 4);
    }

    #[test]
    fn revision_keys_are_required_and_paired() {
        let mut body = json!({
            "requestId": "A0000000-0000-4000-8000-000000000320",
            "code": " CODE ", "name": " 과정 ", "active": true
        });
        assert!(Command::course(&body).is_err());
        body["id"] = Value::Null;
        body["rowVersion"] = Value::Null;
        assert_eq!(Command::course(&body).unwrap().hash_input()["code"], "CODE");
        body["rowVersion"] = json!(1);
        assert!(Command::course(&body).is_err());
        body["id"] = body["requestId"].clone();
        body["code"] = json!("abc");
        assert!(Command::course(&body).is_err());
    }

    #[test]
    fn page_uses_last_query_value_and_js_number() {
        assert_eq!(
            RequiredQuery::parse(Some("page=bad&page=0x19"))
                .unwrap()
                .page,
            25
        );
        assert!(RequiredQuery::parse(Some("page=100001")).is_err());
    }
}

//! 교육 신청 입력과 응답. 계약의 공백, null, 키 순서는 검토와 재전송에 사용한다.
use super::{EducationCourse, EducationDraftSummary, EducationSnapshot};
use ax_kernel::{
    ApiProblem,
    validate::{Fields, expect_object, validation_problem},
};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, ToSchema)]
#[serde(untagged)]
pub(super) enum EducationRequestSave {
    Create(EducationDraftCreate),
    Update(EducationDraftUpdate),
}

// 생성과 수정 중 한 형식만 일치해야 하므로 두 객체 모두 추가 키를 거부한다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EducationDraftCreate {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(required = true, min_length = 1, max_length = 20)]
    course_id: Option<String>,
    #[schema(max_length = 4000)]
    reason: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EducationDraftUpdate {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(required = true, min_length = 1, max_length = 20)]
    course_id: Option<String>,
    #[schema(max_length = 4000)]
    reason: String,
    #[schema(format = Uuid)]
    pub id: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
}

impl EducationRequestSave {
    pub fn parse(value: &Value) -> Result<Self, ApiProblem> {
        let invalid = || validation_problem([(Vec::new(), "Invalid input".to_owned())]);
        let obj = value.as_object().ok_or_else(invalid)?;
        let mut fields = Fields::new(obj);
        let request_id = fields.uuid("requestId");
        let course_id = if obj.get("courseId") == Some(&Value::Null) {
            None
        } else {
            fields.sized("courseId", 1, 20).map(str::to_owned)
        };
        let reason = fields.sized("reason", 0, 4000).map(str::to_owned);
        if fields.aborted() {
            return Err(invalid());
        }
        // Zod union은 수정 분기가 타입 오류로 중단되면 생성 분기의 상세 오류를 내고,
        // 두 분기가 모두 검사까지 진행해 실패하면 루트의 Invalid input을 낸다.
        let mut update = Fields::new(obj);
        let id = update.uuid("id");
        let row_version = update.positive("rowVersion", None);
        if update.aborted() {
            fields.strict(&["requestId", "courseId", "reason"]);
            return fields.finish(|| {
                Some(Self::Create(EducationDraftCreate {
                    request_id: request_id?,
                    course_id,
                    reason: reason?,
                }))
            });
        }
        update.strict(&["requestId", "courseId", "reason", "id", "rowVersion"]);
        if fields.failed() || update.failed() {
            return Err(invalid());
        }
        update.finish(|| {
            Some(Self::Update(EducationDraftUpdate {
                request_id: request_id?,
                course_id,
                reason: reason?,
                id: id?,
                row_version: row_version?,
            }))
        })
    }
    pub fn request_id(&self) -> &str {
        match self {
            Self::Create(input) => &input.request_id,
            Self::Update(input) => &input.request_id,
        }
    }
    pub fn content(&self) -> (Option<&str>, &str) {
        match self {
            Self::Create(input) => (input.course_id.as_deref(), &input.reason),
            Self::Update(input) => (input.course_id.as_deref(), &input.reason),
        }
    }
    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EducationSubmitCommand {
    #[schema(format = Uuid)]
    pub request_id: String,
    #[schema(minimum = 1)]
    pub row_version: i64,
    #[schema(pattern = "^[a-f0-9]{64}$")]
    pub review_token: String,
}

impl EducationSubmitCommand {
    pub fn parse(value: &Value) -> Result<Self, ApiProblem> {
        let mut f = Fields::new(expect_object(value)?);
        let request_id = f.uuid("requestId");
        let row_version = f.positive("rowVersion", None);
        let review_token = f.pattern(
            "reviewToken",
            |s| s.len() == 64 && s.bytes().all(|b| matches!(b,b'a'..=b'f'|b'0'..=b'9')),
            r"/^[a-f0-9]{64}$/",
        );
        f.strict(&["requestId", "rowVersion", "reviewToken"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                row_version: row_version?,
                review_token: review_token?,
            })
        })
    }
    pub fn hash_input(&self, id: &str) -> Value {
        json!({"id":id,"input":self})
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SavedEducationDraft {
    pub id: Uuid,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EducationDraft {
    #[serde(flatten)]
    pub summary: EducationDraftSummary,
    pub reason: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct EducationCourseOption {
    #[serde(flatten)]
    pub course: EducationCourse,
    pub accepting_requests: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub available: Option<bool>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct EducationEmployee {
    pub employee_no: String,
    pub name: String,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EducationApplicant {
    pub account: String,
    #[schema(required = true)]
    pub employee: Option<EducationEmployee>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EducationInbox {
    pub drafts: Vec<EducationDraftSummary>,
    pub courses: Vec<EducationCourseOption>,
    pub applicant: EducationApplicant,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EducationReviewStep {
    pub label: String,
    pub name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct EducationReview {
    #[serde(flatten)]
    pub snapshot: EducationSnapshot,
    pub row_version: i32,
    pub steps: Vec<EducationReviewStep>,
    pub review_token: String,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/education-requests.json"
        ))
        .unwrap();
        for (operation, count) in [("education.draft.save", 4), ("education.submit", 1)] {
            let cases = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|op| op["operation"] == operation)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let payload = if operation == "education.submit" {
                    EducationSubmitCommand::parse(&case["body"])
                        .unwrap()
                        .hash_input(case["ctx"]["id"].as_str().unwrap())
                } else {
                    EducationRequestSave::parse(&case["body"])
                        .unwrap()
                        .hash_input()
                };
                assert_eq!(
                    command::stringify(&payload),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(
                    command::digest(&payload),
                    case["sha256"],
                    "{}",
                    case["name"]
                );
            }
        }
    }

    #[test]
    fn draft_union_reports_only_surviving_branch_issues() {
        let id = "11111111-1111-4111-8111-111111111111";
        let mut body = json!({"requestId":id,"courseId":null,"reason":"","id":id});
        let issue =
            |v: &Value| json!(EducationRequestSave::parse(v).unwrap_err())["issues"].clone();
        assert_eq!(
            issue(&body),
            json!([{"path":[],"message":"Unrecognized key: \"id\""}])
        );
        body["rowVersion"] = json!(0);
        assert_eq!(issue(&body), json!([{"path":[],"message":"Invalid input"}]));
        assert_eq!(
            issue(&json!({"requestId":"x","courseId":"","reason":""})),
            json!([
                {"path":["requestId"],"message":"Invalid UUID"},
                {"path":["courseId"],"message":"Too small: expected string to have >=1 characters"}
            ])
        );
        assert_eq!(
            issue(&Value::Null),
            json!([{"path":[],"message":"Invalid input"}])
        );
    }
}

//! 기본급 이력 계약. 검증 후에도 금액의 원문 소수 자릿수는 해시에 포함한다.
use crate::payroll::{calculation::whole_won_salary, profile::work_date};
use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, expect_object, js_number_value, js_trim, optional, validation_problem},
};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug)]
pub struct PayrollProfileQuery {
    pub(super) employee: String,
    pub(super) employee_id: Option<String>,
    pub(super) as_of: Option<String>,
    pub(super) page: i64,
}

impl PayrollProfileQuery {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let employee = if obj.contains_key("employee") {
            f.trimmed("employee", 0, 80)
        } else {
            Some(String::new())
        };
        let employee_id = f.optional_uuid("employeeId");
        let as_of = optional(obj.contains_key("asOf"), || work_date(&mut f, "asOf"));
        let page = if obj.contains_key("page") {
            f.checked_int("page", js_number_value(obj.get("page")), 1., Some(10_000.))
        } else {
            Some(1)
        };
        f.finish(|| {
            Some(Self {
                employee: employee?,
                employee_id: employee_id?,
                as_of: as_of?,
                page: page?,
            })
        })
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum PayrollProfileCommand {
    #[serde(rename_all = "camelCase")]
    Schedule {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(format = Date)]
        effective_from: String,
        #[schema(pattern = r"^[1-9][0-9]{0,13}(?:\.0{1,2})?$")]
        monthly_salary: String,
        #[schema(min_length = 1, max_length = 160)]
        evidence_ref: String,
        #[schema(min_length = 1, max_length = 300)]
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        profile_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(min_length = 1, max_length = 300)]
        reason: String,
    },
}

impl PayrollProfileCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let obj = expect_object(body)?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId");
        match body["action"].as_str() {
            Some("schedule") => {
                let employee_id = f.uuid("employeeId");
                let effective_from = work_date(&mut f, "effectiveFrom");
                let monthly_salary = f.string("monthlySalary").map(js_trim);
                if monthly_salary.is_some() && whole_won_salary(monthly_salary).is_none() {
                    f.fail(
                        "monthlySalary",
                        "기본급은 0원보다 큰 원 단위 금액을 14자리 이내로 입력하세요.",
                    );
                }
                let evidence_ref = f.trimmed("evidenceRef", 1, 160);
                let reason = f.trimmed("reason", 1, 300);
                f.strict(&[
                    "action",
                    "requestId",
                    "employeeId",
                    "effectiveFrom",
                    "monthlySalary",
                    "evidenceRef",
                    "reason",
                ]);
                f.finish(|| {
                    Some(Self::Schedule {
                        request_id: request_id?,
                        employee_id: employee_id?,
                        effective_from: effective_from?,
                        monthly_salary: monthly_salary?.to_owned(),
                        evidence_ref: evidence_ref?,
                        reason: reason?,
                    })
                })
            }
            Some("cancel") => {
                let profile_id = f.uuid("profileId");
                let row_version = f.positive("rowVersion", None);
                let reason = f.trimmed("reason", 1, 300);
                f.strict(&["action", "requestId", "profileId", "rowVersion", "reason"]);
                f.finish(|| {
                    Some(Self::Cancel {
                        request_id: request_id?,
                        profile_id: profile_id?,
                        row_version: row_version?,
                        reason: reason?,
                    })
                })
            }
            _ => Err(validation_problem([(
                vec![Value::from("action")],
                "Invalid discriminator value. Expected 'schedule' | 'cancel'".to_owned(),
            )])),
        }
    }
    pub(super) fn action(&self) -> &'static str {
        match self {
            Self::Schedule { .. } => "payroll.profile.schedule",
            Self::Cancel { .. } => "payroll.profile.cancel",
        }
    }
    pub(super) fn request_id(&self) -> &str {
        match self {
            Self::Schedule { request_id, .. } | Self::Cancel { request_id, .. } => request_id,
        }
    }
    pub(super) fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollProfileEmployee {
    pub id: Uuid,
    pub employee_no: String,
    pub name: String,
    pub org_name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollProfile {
    pub id: Uuid,
    #[schema(format = Date)]
    pub effective_from: String,
    pub monthly_salary: String,
    pub evidence_ref: String,
    pub reason: String,
    pub row_version: i32,
    #[schema(pattern = "^(ACTIVE|CANCELLED)$")]
    pub status: String,
    #[schema(pattern = "^(BASELINE|HR)$")]
    pub source: String,
    #[schema(required = true)]
    pub cancellation_reason: Option<String>,
    pub can_cancel: bool,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(required=true,format = DateTime)]
    pub cancelled_at: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollProfileOverview {
    #[schema(format = Date)]
    pub today: String,
    #[schema(format = Date)]
    pub as_of: String,
    pub employees: Vec<PayrollProfileEmployee>,
    #[schema(required = true)]
    pub selected: Option<PayrollProfileEmployee>,
    #[schema(required = true)]
    pub active_profile: Option<PayrollProfile>,
    pub history: Vec<PayrollProfile>,
    pub can_write: bool,
    pub has_next_page: bool,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;
    #[test]
    fn hashes_match_ts_call_sites() {
        let data: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/payroll-profiles.json"
        ))
        .unwrap();
        let op = &data["operations"][0];
        assert_eq!(op["operation"], "payroll.profile");
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let cmd = PayrollProfileCommand::parse(&case["body"]).unwrap();
            let input = cmd.hash_input();
            assert_eq!(command::stringify(&input), case["serialized"]);
            assert_eq!(command::digest(&input), case["sha256"]);
        }
    }
}

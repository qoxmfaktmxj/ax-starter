//! TS packages/contracts/payroll-tax-profiles.ts. safeParse 실패는 업무별 422로 반환한다.
use crate::payroll::profile::work_date;
use ax_kernel::{
    ApiProblem,
    http::search_params,
    validate::{Fields, optional},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

pub(super) struct TaxProfileQuery {
    pub employee_id: String,
    pub as_of: Option<String>,
}

impl TaxProfileQuery {
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let employee_id = f.uuid("employeeId");
        let as_of = optional(obj.contains_key("asOf"), || work_date(&mut f, "asOf"));
        f.finish(|| {
            Some(Self {
                employee_id: employee_id?,
                as_of: as_of?,
            })
        })
        .map_err(|_| ApiProblem::invalid("사원과 기준일을 확인하세요."))
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum PayrollTaxProfileCommand {
    #[serde(rename_all = "camelCase")]
    Schedule {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(format = Date)]
        effective_from: String,
        #[schema(minimum = 1, maximum = 1000)]
        family_count: i32,
        #[schema(minimum = 0, maximum = 999)]
        eligible_children: i32,
        #[schema(minimum = 80, maximum = 120, multiple_of = 20)]
        rate: i32,
        meal_exempt: bool,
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

impl PayrollTaxProfileCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        Self::validated(body).ok_or_else(|| ApiProblem::invalid("효력일, 본인을 포함한 공제대상가족 수, 그보다 적은 적격 자녀 수, 원천징수 비율과 사유를 확인하세요."))
    }

    fn validated(body: &Value) -> Option<Self> {
        let mut f = Fields::new(body.as_object()?);
        let request_id = f.uuid("requestId")?;
        let reason = f.trimmed("reason", 1, 300)?;
        let cmd = match body["action"].as_str()? {
            "schedule" => {
                f.strict(&[
                    "action",
                    "requestId",
                    "employeeId",
                    "effectiveFrom",
                    "familyCount",
                    "eligibleChildren",
                    "rate",
                    "mealExempt",
                    "reason",
                ]);
                let family_count = f.int("familyCount", 1., Some(1000.))? as i32;
                let eligible_children = f.int("eligibleChildren", 0., Some(999.))? as i32;
                let rate = f.int("rate", 80., Some(120.))? as i32;
                if eligible_children >= family_count || !matches!(rate, 80 | 100 | 120) {
                    return None;
                }
                Self::Schedule {
                    request_id,
                    employee_id: f.uuid("employeeId")?,
                    effective_from: work_date(&mut f, "effectiveFrom")?,
                    family_count,
                    eligible_children,
                    rate,
                    meal_exempt: body["mealExempt"].as_bool()?,
                    reason,
                }
            }
            "cancel" => {
                f.strict(&["action", "requestId", "profileId", "rowVersion", "reason"]);
                Self::Cancel {
                    request_id,
                    profile_id: f.uuid("profileId")?,
                    row_version: f.positive("rowVersion", None)?,
                    reason,
                }
            }
            _ => return None,
        };
        (!f.failed()).then_some(cmd)
    }
    pub fn metadata(&self) -> (&'static str, &str, &'static [&'static str]) {
        match self {
            Self::Schedule { request_id, .. } => (
                "payroll.taxProfile.schedule",
                request_id,
                &[
                    "effectiveFrom",
                    "familyCount",
                    "eligibleChildren",
                    "rate",
                    "mealExempt",
                ],
            ),
            Self::Cancel { request_id, .. } => (
                "payroll.taxProfile.cancel",
                request_id,
                &["status", "cancellationReason"],
            ),
        }
    }
    pub fn hash_input(&self) -> Value {
        json!(self)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PayrollTaxProfileSummary)]
pub struct TaxProfileSummary {
    #[schema(format = Date)]
    pub effective_from: String,
    pub family_count: i32,
    pub eligible_children: i32,
    #[schema(minimum = 80, maximum = 120, multiple_of = 20)]
    pub rate: i32,
    pub meal_exempt: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollTaxProfile {
    #[serde(flatten)]
    pub summary: TaxProfileSummary,
    pub id: Uuid,
    pub reason: String,
    pub row_version: i32,
    #[schema(pattern = "^(ACTIVE|CANCELLED)$")]
    pub status: String,
    pub can_cancel: bool,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(required=true,format = DateTime)]
    pub cancelled_at: Option<String>,
    #[schema(required = true)]
    pub cancellation_reason: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollTaxProfileOverview {
    #[schema(format = Date)]
    pub today: String,
    #[schema(format = Date)]
    pub as_of: String,
    pub employee_id: Uuid,
    #[schema(required = true)]
    pub active: Option<PayrollTaxProfile>,
    pub history: Vec<PayrollTaxProfile>,
    pub can_write: bool,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/payroll-tax-profiles.json"
        ))
        .unwrap();
        let ops = fixture["operations"].as_array().unwrap();
        assert_eq!(ops.len(), 2);
        for op in ops {
            let cases = op["cases"].as_array().unwrap();
            assert_eq!(cases.len(), 1);
            for case in cases {
                let cmd = PayrollTaxProfileCommand::parse(&case["body"]).unwrap();
                assert_eq!(cmd.metadata().0, op["operation"]);
                let input = cmd.hash_input();
                assert_eq!(command::stringify(&input), case["serialized"]);
                assert_eq!(command::digest(&input), case["sha256"]);
            }
        }
    }

    #[test]
    fn family_includes_self_and_rates_are_discrete() {
        let mut input = json!({"action":"schedule","requestId":"11111111-1111-4111-8111-111111111111",
            "employeeId":"22222222-2222-4222-8222-222222222222","effectiveFrom":"2027-01-01","familyCount":2,
            "eligibleChildren":1,"rate":80,"mealExempt":false,"reason":"가상 과세 프로필"});
        for rate in [80, 100, 120] {
            input["rate"] = json!(rate);
            assert!(PayrollTaxProfileCommand::parse(&input).is_ok());
        }
        for (field, value) in [
            ("rate", json!(90)),
            ("familyCount", json!(1)),
            ("eligibleChildren", json!(2)),
            ("mealExempt", json!(0)),
            ("asOf", Value::Null),
        ] {
            let mut invalid = input.clone();
            invalid[field] = value;
            assert!(PayrollTaxProfileCommand::parse(&invalid).is_err());
        }
    }
}

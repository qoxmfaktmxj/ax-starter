//! packages/contracts/benefits.ts. 서명에서 UUID 대소문자와 Zod 필드 순서를 유지한다.
use ax_kernel::{
    ApiProblem,
    validate::{Fields, is_iso_date, optional},
};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenefitPolicyCommand {
    #[schema(format=Uuid)]
    pub(super) request_id: String,
    #[schema(format=Uuid,required=true)]
    pub(super) id: Option<String>,
    #[schema(minimum = 1, required = true)]
    pub(super) row_version: Option<i64>,
    #[schema(format=Uuid,required=true)]
    pub(super) org_id: Option<String>,
    #[schema(pattern = "^[A-Z0-9_-]{1,24}$")]
    pub(super) code: String,
    #[schema(min_length = 1, max_length = 120)]
    pub(super) name: String,
    #[schema(minimum = 1, maximum = 1000000000)]
    pub(super) limit_amount: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, pattern = "^(ONCE|MONTHLY|ANNUAL)$")]
    pub(super) cycle: Option<&'static str>,
    #[schema(format=Date)]
    pub(super) starts_on: String,
    #[schema(format=Date)]
    pub(super) ends_on: String,
    pub(super) active: bool,
    #[schema(pattern = "^(earning|companyDeduction)$")]
    pub(super) payroll_kind: Option<&'static str>,
}

fn money(f: &mut Fields<'_>, key: &str) -> Option<i32> {
    f.int(key, 1.0, Some(1_000_000_000.0))
        .and_then(|v| i32::try_from(v).ok())
}

impl BenefitPolicyCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        Self::validate(body)
            .ok_or_else(|| ApiProblem::invalid("지원항목, 한도, 유효기간을 확인하세요."))
    }
    fn validate(body: &Value) -> Option<Self> {
        let obj = body.as_object()?;
        let mut f = Fields::new(obj);
        f.strict(&[
            "requestId",
            "id",
            "rowVersion",
            "orgId",
            "code",
            "name",
            "limitAmount",
            "cycle",
            "startsOn",
            "endsOn",
            "active",
            "payrollKind",
        ]);
        let id = optional(!obj.get("id")?.is_null(), || f.uuid("id"))?;
        let row_version = optional(!obj.get("rowVersion")?.is_null(), || {
            f.positive("rowVersion", None)
        })?;
        let org_id = optional(!obj.get("orgId")?.is_null(), || f.uuid("orgId"))?;
        let code = f.trimmed("code", 1, 24)?;
        if !code
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
        {
            return None;
        }
        let cmd = Self {
            request_id: f.uuid("requestId")?,
            id,
            row_version,
            org_id,
            code,
            name: f.trimmed("name", 1, 120)?,
            limit_amount: money(&mut f, "limitAmount")?,
            cycle: optional(obj.contains_key("cycle"), || {
                f.one_of("cycle", &["ONCE", "MONTHLY", "ANNUAL"])
            })?,
            starts_on: f.iso_date("startsOn")?,
            ends_on: f.iso_date("endsOn")?,
            active: body["active"].as_bool()?,
            payroll_kind: optional(!body["payrollKind"].is_null(), || {
                f.one_of("payrollKind", &["earning", "companyDeduction"])
            })?,
        };
        (!f.failed()
            && cmd.starts_on <= cmd.ends_on
            && cmd.id.is_none() == cmd.row_version.is_none())
        .then_some(cmd)
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenefitRequestCommand {
    #[schema(format=Uuid)]
    pub(super) request_id: String,
    #[schema(format=Uuid)]
    pub(super) policy_id: String,
    #[schema(minimum = 1)]
    pub(super) policy_version: i64,
    #[schema(minimum = 1, maximum = 1000000000)]
    pub(super) amount: i32,
    #[schema(min_length = 1, max_length = 500)]
    pub(super) description: String,
}

impl BenefitRequestCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("지원항목, 신청 금액, 신청 사유를 확인하세요.");
        let mut f = Fields::new(body.as_object().ok_or_else(invalid)?);
        f.strict(&[
            "requestId",
            "policyId",
            "policyVersion",
            "amount",
            "description",
        ]);
        let cmd = Self {
            request_id: f.uuid("requestId").ok_or_else(invalid)?,
            policy_id: f.uuid("policyId").ok_or_else(invalid)?,
            policy_version: f.positive("policyVersion", None).ok_or_else(invalid)?,
            amount: money(&mut f, "amount").ok_or_else(invalid)?,
            description: f.trimmed("description", 1, 500).ok_or_else(invalid)?,
        };
        f.finish(|| Some(cmd)).map_err(|_| invalid())
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenefitWithdrawCommand {
    #[schema(format=Uuid)]
    pub(super) request_id: String,
    #[schema(minimum = 1)]
    pub(super) row_version: i64,
}

impl BenefitWithdrawCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("회수할 신청 정보를 확인하세요.");
        let mut f = Fields::new(body.as_object().ok_or_else(invalid)?);
        f.strict(&["requestId", "rowVersion"]);
        let request_id = f.uuid("requestId");
        let row_version = f.positive("rowVersion", None);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                row_version: row_version?,
            })
        })
        .map_err(|_| invalid())
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct BenefitDecisionCommand {
    #[schema(format=Uuid)]
    pub(super) request_id: String,
    #[schema(minimum = 1)]
    pub(super) row_version: i64,
    #[serde(flatten)]
    pub(super) decision: BenefitDecision,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "decision", rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum BenefitDecision {
    #[serde(rename_all = "camelCase")]
    Approved {
        #[schema(minimum = 1, maximum = 1000000000)]
        approved_amount: i32,
        #[schema(pattern = "^[0-9]{4}-(0[1-9]|1[0-2])$")]
        payroll_month: Option<String>,
    },
    Rejected {
        #[schema(min_length = 1, max_length = 500)]
        reason: String,
    },
}

impl BenefitDecisionCommand {
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("승인 금액 또는 반려 사유를 확인하세요.");
        let mut f = Fields::new(body.as_object().ok_or_else(invalid)?);
        let request_id = f.uuid("requestId").ok_or_else(invalid)?;
        let row_version = f.positive("rowVersion", None).ok_or_else(invalid)?;
        let decision = match body["decision"].as_str() {
            Some("APPROVED") => {
                f.strict(&[
                    "requestId",
                    "rowVersion",
                    "decision",
                    "approvedAmount",
                    "payrollMonth",
                ]);
                let payroll_month = match &body["payrollMonth"] {
                    Value::Null => None,
                    Value::String(s) if is_iso_date(&format!("{s}-01")) => Some(s.clone()),
                    _ => return Err(invalid()),
                };
                BenefitDecision::Approved {
                    approved_amount: money(&mut f, "approvedAmount").ok_or_else(invalid)?,
                    payroll_month,
                }
            }
            Some("REJECTED") => {
                f.strict(&["requestId", "rowVersion", "decision", "reason"]);
                BenefitDecision::Rejected {
                    reason: f.trimmed("reason", 1, 500).ok_or_else(invalid)?,
                }
            }
            _ => return Err(invalid()),
        };
        f.finish(|| {
            Some(Self {
                request_id,
                row_version,
                decision,
            })
        })
        .map_err(|_| invalid())
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct BenefitResult {
    #[schema(format=Uuid)]
    pub id: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct BenefitsWorkspace {
    #[schema(format=Date)]
    pub today: String,
    pub can_apply: bool,
    pub can_manage: bool,
    pub can_manage_global: bool,
    pub organizations: Vec<BenefitOrganization>,
    pub policies: Vec<AvailableBenefitPolicy>,
    pub manageable_policies: Vec<BenefitPolicy>,
    pub history: Vec<BenefitRequest>,
    pub inbox: Vec<BenefitRequest>,
    pub history_page_count: i64,
    pub inbox_page_count: i64,
}

#[derive(Serialize, ToSchema)]
pub(super) struct BenefitOrganization {
    pub id: Uuid,
    pub name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct BenefitPolicy {
    pub id: Uuid,
    #[schema(required = true)]
    pub org_id: Option<Uuid>,
    pub code: String,
    pub name: String,
    pub limit_amount: i32,
    #[schema(pattern = "^(ONCE|MONTHLY|ANNUAL)$")]
    pub cycle: String,
    #[schema(format=Date)]
    pub starts_on: String,
    #[schema(format=Date)]
    pub ends_on: String,
    pub active: bool,
    #[schema(required = true, pattern = "^(earning|companyDeduction)$")]
    pub payroll_kind: Option<String>,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct AvailableBenefitPolicy {
    #[serde(flatten)]
    pub policy: BenefitPolicy,
    pub pending_amount: i64,
    pub approved_total: i64,
    pub available_amount: i64,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct BenefitRequest {
    pub id: Uuid,
    pub policy_id: Uuid,
    pub benefit_name: String,
    pub employee_name: String,
    pub org_name: String,
    pub limit_amount: i32,
    #[schema(required = true)]
    pub budget_period: Option<String>,
    pub amount: i32,
    pub description: String,
    #[schema(pattern = "^(PENDING|APPROVED|REJECTED|WITHDRAWN)$")]
    pub status: String,
    #[schema(required = true)]
    pub approved_amount: Option<i32>,
    #[schema(required = true, pattern = "^(earning|companyDeduction)$")]
    pub payroll_kind: Option<String>,
    #[schema(required = true)]
    pub payroll_month: Option<String>,
    #[schema(required = true)]
    pub reason: Option<String>,
    pub row_version: i32,
    #[schema(format=DateTime)]
    pub submitted_at: String,
    #[schema(required=true,format=DateTime)]
    pub withdrawn_at: Option<String>,
}

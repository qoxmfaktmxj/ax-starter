//! 저장 당시 공제 근거와 명세 공개 필드를 구분한다.
use super::{
    input::PayrollInsuranceAdjustment,
    pay_schedule::PayDateSuggestion,
    salary_basis::{PayrollSalaryBasis, PayrollSalaryBasisEvidence},
};
use crate::tax_profiles::TaxProfileSummary;
use ax_rules::day_work::WorkRegimeDay;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollItem {
    pub code: String,
    pub name: String,
    pub kind: String,
    pub enabled: bool,
    pub row_version: i32,
    #[schema(required = true)]
    pub account_code: Option<String>,
    #[schema(required = true)]
    pub non_taxable: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollLine {
    pub code: String,
    pub name: String,
    pub kind: String,
    pub amount: String,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollBenefit {
    pub id: String,
    pub row_version: i32,
    pub name: String,
    pub kind: String,
    pub amount: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollInsuranceNotice {
    pub id: String,
    pub kind: String,
    pub row_version: i32,
    pub month: String,
    #[schema(required = true)]
    pub basis_amount: Option<String>,
    pub reference: String,
    pub ordinary_amount: String,
    pub adjustments: Vec<PayrollInsuranceAdjustment>,
    pub total_amount: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollInsuranceEvidence {
    pub item_code: String,
    pub notice: PayrollInsuranceNotice,
}

// 수동 간이세액의 항목 순서는 요청 해시에도 사용된다.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WithholdingEvidence {
    pub item_code: String,
    pub income_tax: String,
    pub rate: i32,
    pub effective_from: String,
    pub source_sha256: String,
    pub source_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub override_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub taxable_monthly: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub non_taxable_amount: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tax_profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tax_profile_row_version: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LocalIncomeTaxEvidence {
    pub item_code: String,
    pub income_tax_item_code: String,
    pub income_tax: String,
    pub amount: String,
    pub rule: String,
    pub source_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollRegimeBasis {
    #[serde(flatten)]
    pub regime: WorkRegimeDay,
    pub from: String,
    pub to: String,
    pub planned_minutes: i64,
    pub worked_minutes: i64,
    pub approved_leave_minutes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollAttendance {
    pub version: String,
    pub closed_at: String,
    pub planned_minutes: i64,
    pub worked_minutes: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub night_worked_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_worked_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub calendar_night_worked_minutes: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PayrollFigures {
    pub amounts: Vec<PayrollLine>,
    pub gross: String,
    pub deductions: String,
    pub net: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salary_basis_evidence: Option<PayrollSalaryBasisEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub withholding_evidence: Option<WithholdingEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insurance_evidence: Option<Vec<PayrollInsuranceEvidence>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_regimes: Option<Vec<PayrollRegimeBasis>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollSnapshot {
    pub employee_no: String,
    pub employee_name: String,
    pub pay_date: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub statutory_verification: Option<String>,
    #[serde(flatten)]
    pub evidence: PayrollEvidence,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_income_tax_evidence: Option<LocalIncomeTaxEvidence>,
    #[serde(default)]
    pub benefits: Vec<PayrollBenefit>,
    pub attendance: PayrollAttendance,
    #[serde(flatten)]
    pub figures: PayrollFigures,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollStatement {
    pub employee_no: String,
    pub employee_name: String,
    pub pay_date: String,
    pub attendance: PayrollAttendance,
    #[serde(flatten)]
    pub figures: PayrollFigures,
    pub month: String,
    pub status: String,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(tag = "mode")]
pub(super) enum PayrollView {
    #[serde(rename = "self", rename_all = "camelCase")]
    Own {
        #[schema(required = true)]
        statement: Option<Box<PayrollStatement>>,
        #[schema(required = true)]
        tax_profile: Option<TaxProfileSummary>,
    },
    #[serde(rename = "manage")]
    Manage(Box<ManagedPayroll>),
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManagedPayroll {
    pub employee_no: String,
    pub employee_name: String,
    #[schema(required = true)]
    pub monthly_salary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salary_basis: Option<PayrollSalaryBasis>,
    #[serde(flatten)]
    pub evidence: PayrollEvidence,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type=Option<PayDateSuggestion>)]
    pub suggested_pay_date: Option<Option<PayDateSuggestion>>,
    pub attendance_closed: bool,
    pub after_retirement_month: bool,
    #[schema(required = true)]
    pub statutory_verification: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_income_tax_evidence: Option<LocalIncomeTaxEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type=Option<TaxProfileSummary>)]
    pub tax_profile: Option<Option<TaxProfileSummary>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub insurance_notices: Option<Vec<PayrollInsuranceNotice>>,
    pub benefits: Vec<PayrollBenefit>,
    pub items: Vec<PayrollItem>,
    #[schema(required = true)]
    pub statement: Option<PayrollStatement>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollRegisterRow {
    pub employee_no: String,
    pub employee_name: String,
    pub attendance_closed: bool,
    #[schema(pattern = "^(blocked|uncalculated|stale|ready|finalized)$")]
    pub status: String,
    #[schema(required = true)]
    pub issue: Option<String>,
    #[schema(required = true)]
    pub statement: Option<PayrollStatement>,
    #[schema(required = true)]
    pub statutory_verification: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub salary_basis: Option<PayrollSalaryBasis>,
    #[serde(flatten)]
    pub evidence: PayrollEvidence,
}
#[derive(Serialize, ToSchema)]
pub(super) struct PayrollOrganization {
    pub id: Uuid,
    pub name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayrollRegister {
    pub organizations: Vec<PayrollOrganization>,
    pub rows: Vec<PayrollRegisterRow>,
    pub month: String,
    #[schema(required = true)]
    pub org_id: Option<String>,
    pub page: i64,
    pub has_next: bool,
    pub finance_closed: bool,
}

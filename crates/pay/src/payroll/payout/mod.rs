//! 귀속 조직의 확정 급여와 회계 원장을 대조한다.
pub mod report;
mod routes;
mod service;

pub(crate) use routes::router;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub const WORKBOOK_TYPE: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

// organization과 행의 선언 순서는 TS digest([organization, month, rows, signature])에 포함된다.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PayoutOrganization {
    pub id: String,
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollPayoutRow {
    pub employee_no: String,
    pub employee_name: String,
    #[schema(format = Date)]
    pub pay_date: String,
    pub gross: String,
    pub deductions: String,
    pub net: String,
    #[schema(required = true)]
    pub journal_no: Option<String>,
    #[schema(required=true,format = Date)]
    pub posting_date: Option<String>,
    #[schema(required = true)]
    pub ledger_payable: Option<String>,
    #[schema(pattern = "^(matched|unposted|mismatch)$")]
    pub reconciliation: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollPayoutTotals {
    pub count: usize,
    pub gross: String,
    pub deductions: String,
    pub net: String,
    pub ledger_payable: String,
    pub unmatched: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollPayout {
    pub organization: PayoutOrganization,
    pub month: String,
    pub rows: Vec<PayrollPayoutRow>,
    pub version: String,
    pub totals: PayrollPayoutTotals,
    pub page: usize,
    pub has_next: bool,
    pub may_download: bool,
}

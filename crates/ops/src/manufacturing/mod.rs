//! 생산 기준, 수불, LOT 추적과 품질 검사.
mod dto;
mod lot;
mod lot_dto;
pub mod lot_post;
mod nc_dto;
#[cfg(test)]
mod nc_vectors;
mod nonconformance;
mod orders;
mod plan_dto;
mod plan_math;
mod plan_routes;
#[cfg(test)]
mod plan_vectors;
mod planning;
mod quality;
pub mod quantity;
mod routes;
mod service;
mod snapshot;
mod stock;

pub use ax_finance::valuation::{ReceiptValuation, StockEntryRef, ValuationLeg};
pub use dto::{
    CheckKind, InspectionReading, LotAllocation, LotMetadata, Material, Operation, QualityCheck,
    allocation, list, quantity as quantity_field,
};
pub use orders::{NewWorkOrder, create_work_order};
pub use quality::{InspectionFinding, evaluate_checks};
pub(crate) use routes::router;
pub use service::{ManufacturingAccess, manufacturing_scope};
pub use stock::{
    EntryDetails, PurchaseReturnLine, ReturnStockLine, SalesIssueLine, StockLine, SubcontractMove,
    post_entry, post_purchase_return_stock, post_sales_issue, post_sales_return_stock,
    post_subcontract_stock, require_warehouses,
};

use ax_kernel::{ApiProblem, time::js_iso_string};
use ax_rules::attendance::unix_ms;
use axum::http::StatusCode;
use time::OffsetDateTime;

fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("이 조직의 제조 업무를 이용할 수 없습니다.")
}
fn invalid(message: &str) -> ApiProblem {
    ApiProblem::new(
        StatusCode::BAD_REQUEST,
        "INVALID_MANUFACTURING_INPUT",
        message,
    )
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "MANUFACTURING_CONFLICT")
}
fn timestamp(value: OffsetDateTime) -> Result<String, ApiProblem> {
    js_iso_string(unix_ms(value)).ok_or_else(ApiProblem::internal)
}

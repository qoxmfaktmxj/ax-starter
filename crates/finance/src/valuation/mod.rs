//! 재고평가 개시, 수불별 이동평균과 원장 대사.
mod dto;
mod post;
mod read;
mod routes;
mod service;

pub use post::{
    InventoryNumber, ReceiptValuation, StockEntryRef, ValuationLeg, ValuationSettings,
    post_inventory_valuation, valuation_settings,
};
pub(crate) use routes::router;
pub use service::open_inventory_valuation;

use ax_kernel::ApiProblem;

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "INVENTORY_VALUATION_CONFLICT")
}

//! 결재 상세와 동일한 트랜잭션에서 구매 원문과 발주 잔량을 조회한다.
use async_trait::async_trait;
use ax_kernel::{ApiProblem, db::Tx};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

#[async_trait]
pub trait ApprovalSnapshotPort: Send + Sync {
    async fn purchase(
        &self,
        tx: &mut Tx,
        approval_id: Uuid,
    ) -> Result<PurchaseSnapshot, ApiProblem>;
}

#[derive(Debug, Serialize, ToSchema)]
pub struct PurchaseSnapshot {
    pub lines: Vec<PurchaseLine>,
    pub orders: Vec<OrderView>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseLine {
    pub source_line_id: Uuid,
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub unit: String,
    pub quantity: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderView {
    pub id: Uuid,
    pub number: String,
    pub supplier: String,
    #[schema(format = DateTime)]
    pub created_at: String,
    #[schema(format = DateTime, required = true)]
    pub confirmed_at: Option<String>,
    pub lines: Vec<OrderLine>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderLine {
    pub source_line_id: Uuid,
    pub quantity: i32,
    pub received: i32,
}

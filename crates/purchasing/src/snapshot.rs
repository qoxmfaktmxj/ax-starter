use async_trait::async_trait;
use ax_approval::ports::{
    ApprovalSnapshotPort, OrderLine, OrderView, PurchaseLine, PurchaseSnapshot,
};
use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::js_iso_string,
};
use uuid::Uuid;

use crate::number::po_number;

pub struct PurchaseSnapshotAdapter;

#[async_trait]
impl ApprovalSnapshotPort for PurchaseSnapshotAdapter {
    async fn purchase(
        &self,
        tx: &mut Tx,
        approval_id: Uuid,
    ) -> Result<PurchaseSnapshot, ApiProblem> {
        purchase_snapshot(tx, approval_id).await
    }
}

pub async fn purchase_snapshot(
    tx: &mut Tx,
    approval_id: Uuid,
) -> Result<PurchaseSnapshot, ApiProblem> {
    let lines = sqlx::query_as!(
        PurchaseLine,
        "SELECT source_line_id, item_id AS id, code, name, unit, quantity
         FROM purchase_lines WHERE approval_id=$1 ORDER BY ordinal",
        approval_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if lines.is_empty() {
        return Err(ApiProblem::not_found("신청서를 찾을 수 없습니다."));
    }
    let rows = sqlx::query!(
        r#"SELECT o.id, o.number, o.supplier,
                  floor(extract(epoch FROM o.created_at)*1000)::int8 AS "created_ms!",
                  floor(extract(epoch FROM o.confirmed_at)*1000)::int8 AS "confirmed_ms?",
                  l.source_line_id,l.quantity,
                  (SELECT coalesce(sum(r.quantity),0)::integer FROM purchase_receipts r
                   WHERE r.order_id=l.order_id AND r.source_line_id=l.source_line_id) AS "received!"
           FROM purchase_orders o JOIN purchase_order_lines l ON l.order_id=o.id
           WHERE o.approval_id=$1 ORDER BY o.number, l.source_line_id"#,
        approval_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut orders = Vec::<OrderView>::new();
    for row in rows {
        if orders.last().is_none_or(|order| order.id != row.id) {
            orders.push(OrderView {
                id: row.id,
                number: po_number(row.number),
                supplier: row.supplier,
                created_at: js_iso_string(row.created_ms).ok_or_else(ApiProblem::internal)?,
                confirmed_at: row
                    .confirmed_ms
                    .map(|ms| js_iso_string(ms).ok_or_else(ApiProblem::internal))
                    .transpose()?,
                lines: Vec::new(),
            });
        }
        let order = orders.last_mut().ok_or_else(ApiProblem::internal)?;
        order.lines.push(OrderLine {
            source_line_id: row.source_line_id,
            quantity: row.quantity,
            received: row.received,
        });
    }
    Ok(PurchaseSnapshot { lines, orders })
}

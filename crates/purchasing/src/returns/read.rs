//! 반품 목록의 수량은 원입고별 누계다. 다른 입고에 같은 LOT가 있어도 섞지 않는다.
use super::dto::*;
use crate::{number::po_number, order_scope};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    write,
};
use ax_rules::attendance::{format_instant, unix_ms};
use sqlx::PgPool;
use std::collections::HashMap;
use uuid::Uuid;

pub(super) async fn receipt_lots(
    tx: &mut Tx,
    movements: &[Uuid],
) -> Result<HashMap<Uuid, Vec<ReturnableLot>>, ApiProblem> {
    let mut result = HashMap::<Uuid, Vec<ReturnableLot>>::new();
    if movements.is_empty() {
        return Ok(result);
    }
    let rows = sqlx::query!(
        r#"SELECT e.purchase_receipt_id AS "receipt_id!",l.id AS lot_id,l.code,
             trim_scale(lm.quantity - coalesce((
               SELECT sum(abs(out_lot.quantity)) FROM purchase_returns ret
               JOIN stock_movements out_m ON out_m.entry_id=ret.stock_entry_id
               JOIN inventory_lot_movements out_lot ON out_lot.movement_id=out_m.id
               WHERE ret.receipt_id=e.purchase_receipt_id AND out_lot.lot_id=l.id
             ),0))::text AS "returnable!"
           FROM inventory_lot_movements lm JOIN inventory_lots l ON l.id=lm.lot_id
           JOIN stock_movements m ON m.id=lm.movement_id JOIN stock_entries e ON e.id=m.entry_id
           WHERE lm.movement_id=ANY($1) AND e.purchase_receipt_id IS NOT NULL ORDER BY l.code"#,
        movements
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for r in rows {
        result.entry(r.receipt_id).or_default().push(ReturnableLot {
            lot_id: r.lot_id,
            code: r.code,
            returnable: r.returnable,
        });
    }
    Ok(result)
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    page: u32,
) -> Result<PurchaseReturnWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseOrderCreate)?;
    let scope = order_scope(&actor)?;
    let mut raw = sqlx::query!(
        r#"SELECT r.id,r.quantity,r.received_at,a.organization,o.number,o.supplier,l.code,l.name,l.unit,
             e.id AS "entry_id?",m.id AS "movement_id?",w.name AS "warehouse?",v.amount::text AS "valuation_amount?",
             i.id AS "invoice_id?",i.reference AS "invoice_reference?",i.unit_price::text AS "unit_price?",
             (SELECT coalesce(sum(t.quantity),0)::int FROM purchase_returns t WHERE t.receipt_id=r.id) AS "returned!"
           FROM purchase_receipts r
           JOIN purchase_orders o ON o.id=r.order_id
           JOIN approval_requests a ON a.id=o.approval_id
           JOIN purchase_lines l ON l.approval_id=o.approval_id AND l.source_line_id=r.source_line_id
           LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
           LEFT JOIN stock_movements m ON m.entry_id=e.id
           LEFT JOIN manufacturing_warehouses w ON w.id=m.warehouse_id
           LEFT JOIN inventory_valuation_movements v ON v.movement_id=m.id
           LEFT JOIN finance_open_items i ON i.receipt_id=r.id
           WHERE $1::uuid IS NULL OR (a.org_id=$1 AND (e.id IS NULL OR e.org_id=$1))
           ORDER BY r.received_at DESC,r.id DESC LIMIT 21 OFFSET $2"#,
        scope,
        i64::from(page - 1) * 20
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = raw.len() > 20;
    raw.truncate(20);
    let ids = raw.iter().map(|r| r.id).collect::<Vec<_>>();
    let movements = raw.iter().filter_map(|r| r.movement_id).collect::<Vec<_>>();
    let mut lots = receipt_lots(&mut tx, &movements).await?;
    let rows = raw
        .into_iter()
        .map(|r| ReturnReceipt {
            receipt_id: r.id,
            received_at: format_instant(unix_ms(r.received_at)),
            order_number: po_number(r.number),
            supplier: r.supplier,
            organization: r.organization,
            code: r.code,
            name: r.name,
            unit: r.unit,
            received: r.quantity,
            returned: r.returned,
            returnable: r.quantity - r.returned,
            posted: r.entry_id.is_some(),
            warehouse: r.warehouse,
            valuation_amount: r.valuation_amount,
            invoice: r
                .invoice_id
                .zip(r.unit_price)
                .map(|(id, unit_price)| ReturnInvoice {
                    id,
                    unit_price,
                    reference: r.invoice_reference.unwrap_or_default(),
                }),
            lots: lots.remove(&r.id).unwrap_or_default(),
        })
        .collect();
    let mut returns = Vec::new();
    if !ids.is_empty() {
        let history = sqlx::query!(
            r#"SELECT t.id,t.number,t.receipt_id,t.quantity,t.cost::text AS "cost?",t.reason,t.created_at,
                 n.id AS "note_id?",n.amount::text AS "amount?",n.applied::text AS "applied?"
               FROM purchase_returns t LEFT JOIN purchase_debit_notes n ON n.return_id=t.id
               WHERE t.receipt_id=ANY($1) ORDER BY t.number DESC"#,
            &ids
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        for r in history {
            let debit_note = if let Some(id) = r.note_id {
                Some(PurchaseDebitNote {
                    id,
                    amount: r.amount.ok_or_else(ApiProblem::internal)?,
                    applied: r.applied.ok_or_else(ApiProblem::internal)?,
                })
            } else {
                None
            };
            returns.push(PurchaseReturn {
                id: r.id,
                number: document_number(DocumentKind::PurchaseReturn, r.number),
                receipt_id: r.receipt_id,
                quantity: r.quantity,
                cost: r.cost,
                reason: r.reason,
                created_at: format_instant(unix_ms(r.created_at)),
                debit_note,
            });
        }
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(PurchaseReturnWorkspace {
        rows,
        has_next,
        returns,
    })
}

//! 원입고 조직의 재고 잠금 안에서 입고 잔량, LOT 잔량, 청구 상계액을 다시 확인한다.
use super::{dto::PurchaseReturnCommand, read::receipt_lots};
use crate::{order_scope, service::not_found};
use ax_auth::policy::permissions_for_role;
use ax_finance::{
    inventory::{InventoryAccountMapping, lock_inventory, validate_inventory_accounts},
    posting::{FinanceLine, PostingDetails, create_posted_journal},
    valuation::{ValuationSettings, valuation_settings},
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    money::Money,
    rules::{DocumentKind, document_number},
    time::business_date,
    validate::parse_id,
    version,
    write::{self, RowLock},
};
use ax_ops::manufacturing::{
    LotAllocation, PurchaseReturnLine, post_purchase_return_stock, quantity::scaled,
};
use ax_rules::purchasing_rfq::{purchase_return_postings, receipt_return_cost};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::Date;
use uuid::Uuid;

const OP: &str = "purchase.return.create";

fn won(text: &str) -> Result<i128, ApiProblem> {
    text.parse().map_err(|_| ApiProblem::internal())
}

pub(super) async fn post(
    pool: &PgPool,
    session: &Actor,
    input: PurchaseReturnCommand,
) -> Result<Value, ApiProblem> {
    let receipt_id = parse_id(&input.receipt_id)?;
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(pool, session, permissions_for_role, OP, &[Permission::PurchaseOrderCreate], |mut tx, actor| async move {
        let scope = match order_scope(&actor) {
            Ok(s) => s,
            Err(e) => return (tx, Err(e)),
        };
        let org = sqlx::query_scalar!(
            r#"SELECT coalesce(e.org_id,a.org_id) AS "org!"
               FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.order_id
               JOIN approval_requests a ON a.id=o.approval_id
               JOIN purchase_lines l ON l.approval_id=o.approval_id AND l.source_line_id=r.source_line_id
               LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
               WHERE r.id=$1 AND a.status='APPROVED'
                 AND ($2::uuid IS NULL OR (a.org_id=$2 AND (e.id IS NULL OR e.org_id=$2)))"#,
            receipt_id,
            scope
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e));
        let org = match org {
            Ok(Some(id)) => id,
            Ok(None) => return (tx, Err(not_found())),
            Err(e) => return (tx, Err(e)),
        };
        let actor = &actor;
        command::run(tx, actor, OP, &input.request_id, &payload, &["quantity", "stock", "ledger"], |mut tx| async move {
            let result = apply(&mut tx, actor, org, receipt_id, input).await;
            (tx, result)
        })
        .await
    })
    .await
}

struct Origin {
    receipt_id: Uuid,
    movement_id: Uuid,
    item_id: Uuid,
    warehouse_id: Uuid,
}

async fn checked_lots(
    tx: &mut Tx,
    org_id: Uuid,
    origin: &Origin,
    input: &PurchaseReturnCommand,
) -> Result<Option<Vec<LotAllocation>>, ApiProblem> {
    let tracked = sqlx::query_scalar!(
        "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND item_id=$2",
        org_id,
        origin.item_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if tracked.is_none() {
        if input.lot_allocations.is_some() {
            return Err(ApiProblem::invalid(
                "로트 추적 품목이 아니면 로트를 배부할 수 없습니다.",
            ));
        }
        return Ok(None);
    }
    let lots = receipt_lots(tx, &[origin.movement_id])
        .await?
        .remove(&origin.receipt_id)
        .unwrap_or_default();
    if lots.is_empty() {
        return Err(ApiProblem::conflict(
            "로트 추적 개시 이전 입고의 원본 로트를 확인할 수 없습니다.",
            "RETURN_LOT_UNKNOWN",
        ));
    }
    let rows = input.lot_allocations.as_deref().unwrap_or_default();
    let mut total = 0_i128;
    for row in rows {
        total += scaled(&row.quantity)?
    }
    if total != scaled(&input.quantity.to_string())? {
        return Err(ApiProblem::invalid(
            "반품 수량만큼 원입고 로트를 배부하세요.",
        ));
    }
    let mut allocations = Vec::with_capacity(rows.len());
    for row in rows {
        let lot = lots.iter().find(|l| l.lot_id.to_string() == row.lot_id);
        let remaining = lot.map(|l| scaled(&l.returnable)).transpose()?;
        let requested = scaled(&row.quantity)?;
        if remaining.is_none_or(|available| requested > available) {
            return Err(ApiProblem::conflict(
                "원입고 로트의 반품 가능 수량을 초과했습니다.",
                "RETURN_EXCEEDS_LOT",
            ));
        }
        allocations.push(LotAllocation {
            item_id: origin.item_id.to_string(),
            warehouse_id: origin.warehouse_id.to_string(),
            direction: "OUT".into(),
            quantity: row.quantity.clone(),
            lot_id: Some(row.lot_id.clone()),
            new_lot: None,
        });
    }
    Ok(Some(allocations))
}

struct Invoice {
    id: Uuid,
    account_id: Uuid,
    reference: String,
    row_version: i32,
    unit_price: String,
    amount: String,
    paid: String,
    credited: String,
    posting_date: Date,
    lines: Json<Vec<FinanceLine>>,
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    receipt_id: Uuid,
    input: &PurchaseReturnCommand,
) -> Result<Value, ApiProblem> {
    lock_inventory(tx, org_id).await?;
    let scope = order_scope(actor)?;
    let receipt = sqlx::query!(
        r#"SELECT r.quantity,e.org_id AS "entry_org?",m.id AS "movement_id?",m.item_id AS "item_id?",m.warehouse_id AS "warehouse_id?",
             v.amount::text AS "valuation_amount?",i.id AS "invoice_id?",
             (SELECT coalesce(sum(t.quantity),0)::int FROM purchase_returns t WHERE t.receipt_id=r.id) AS "returned!"
           FROM purchase_receipts r
           JOIN purchase_orders o ON o.id=r.order_id
           JOIN approval_requests a ON a.id=o.approval_id
           LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
           LEFT JOIN stock_movements m ON m.entry_id=e.id
           LEFT JOIN inventory_valuation_movements v ON v.movement_id=m.id
           LEFT JOIN finance_open_items i ON i.receipt_id=r.id
           WHERE r.id=$1 AND a.status='APPROVED'
             AND ($2::uuid IS NULL OR (a.org_id=$2 AND (e.id IS NULL OR e.org_id=$2)))
           FOR UPDATE OF r"#,
        receipt_id,scope
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    let (Some(movement_id), Some(item_id), Some(warehouse_id)) =
        (receipt.movement_id, receipt.item_id, receipt.warehouse_id)
    else {
        return Err(ApiProblem::conflict(
            "재고에 반영한 구매 입고만 반품할 수 있습니다.",
            "RETURN_NOT_POSTED",
        ));
    };
    if receipt.entry_org != Some(org_id) {
        return Err(not_found());
    }
    if input.quantity > receipt.quantity - receipt.returned {
        return Err(ApiProblem::conflict(
            "반품 가능 수량이 변경되었습니다. 입고 수량에서 반품한 수량을 뺀 잔량을 확인하세요.",
            "RETURN_EXCEEDS_RECEIPT",
        ));
    }
    let settings = valuation_settings(tx, org_id).await?;
    if settings.is_some() && receipt.valuation_amount.is_none() {
        return Err(ApiProblem::conflict(
            "원입고 평가원가를 확인할 수 없습니다.",
            "RETURN_COST_UNKNOWN",
        ));
    }
    let origin = Origin {
        receipt_id,
        movement_id,
        item_id,
        warehouse_id,
    };
    let lots = checked_lots(tx, org_id, &origin, input).await?;
    let cost = receipt
        .valuation_amount
        .as_deref()
        .map(won)
        .transpose()?
        .map(|amount| {
            receipt_return_cost(
                amount.abs(),
                receipt.quantity,
                receipt.returned,
                input.quantity,
            )
        });
    let invoice = if let Some(invoice_id) = receipt.invoice_id {
        sqlx::query_as!(
            Invoice,
            r#"SELECT i.id,i.account_id,i.reference,i.row_version,i.unit_price::text AS "unit_price!",
                i.amount::text AS "amount!",i.paid::text AS "paid!",i.credited::text AS "credited!",
                j.posting_date,j.lines AS "lines: Json<Vec<FinanceLine>>"
               FROM finance_open_items i JOIN finance_journals j ON j.id=i.id WHERE i.id=$1 FOR UPDATE OF i"#,
            invoice_id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        None
    };
    let stock = post_purchase_return_stock(
        tx,
        actor,
        org_id,
        PurchaseReturnLine {
            item_id,
            warehouse_id,
            quantity: input.quantity,
            cost: cost.map(Money::from),
        },
        lots.as_deref(),
    )
    .await?;
    let header = sqlx::query!(
        "INSERT INTO purchase_returns(org_id,receipt_id,item_id,warehouse_id,stock_entry_id,invoice_id,
            quantity,cost,reason,created_by,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::text::numeric,$9,$10,$11) RETURNING id,number",
        org_id,
        receipt_id,
        item_id,
        warehouse_id,
        stock.id,
        invoice.as_ref().map(|i| i.id),
        input.quantity,
        cost.map(|n| n.to_string()),
        input.reason,
        actor.actor_id,
        stock.created_at
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let number = document_number(DocumentKind::PurchaseReturn, header.number);
    let debit_note_id = if let Some(invoice) = invoice {
        let posting = ReturnPosting {
            header_id: header.id,
            number: &number,
            quantity: input.quantity,
            cost,
            posting_date: business_date(stock.created_at),
        };
        Some(debit_note(tx, actor, invoice, posting, settings).await?)
    } else {
        None
    };
    Ok(json!({"id":header.id,"number":number,"debitNoteId":debit_note_id}))
}

struct ReturnPosting<'a> {
    header_id: Uuid,
    number: &'a str,
    quantity: i32,
    cost: Option<i128>,
    posting_date: Date,
}

fn line(account_id: Uuid, debit: i128, credit: i128) -> FinanceLine {
    FinanceLine {
        account_id: account_id.to_string(),
        debit: debit.to_string(),
        credit: credit.to_string(),
    }
}

async fn debit_note(
    tx: &mut Tx,
    actor: &Actor,
    invoice: Invoice,
    posting: ReturnPosting<'_>,
    settings: Option<ValuationSettings>,
) -> Result<Uuid, ApiProblem> {
    if posting.posting_date < invoice.posting_date {
        return Err(ApiProblem::invalid(
            "원청구일 이후에 반품 채무 감소를 기록하세요.",
        ));
    }
    let credited = won(&invoice.credited)?;
    let open = won(&invoice.amount)? - won(&invoice.paid)? - credited;
    let cost = posting.cost.unwrap_or(0);
    let plan = purchase_return_postings(
        posting.quantity,
        cost,
        cost,
        Some(won(&invoice.unit_price)?),
        Some(open),
    )
    .debit_note
    .ok_or_else(ApiProblem::internal)?;
    let active = sqlx::query_scalar!(
        "SELECT active FROM finance_accounts WHERE id=$1 FOR SHARE",
        invoice.account_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if active != Some(true) {
        return Err(ApiProblem::invalid(
            "청구에 사용한 매입채무 계정의 사용 상태를 확인하세요.",
        ));
    }
    let mut lines = vec![line(invoice.account_id, plan.payable, 0)];
    if posting.cost.is_some() {
        let settings = settings.ok_or_else(ApiProblem::internal)?;
        let clearing = settings.received_not_billed_account_id;
        let variance = settings.price_variance_account_id;
        let mapping = InventoryAccountMapping {
            received_not_billed_account_id: Some(clearing),
            price_variance_account_id: Some(variance),
            ..Default::default()
        };
        validate_inventory_accounts(tx, &mapping, RowLock::Share).await?;
        if plan.clearing != 0 {
            lines.push(line(clearing, 0, plan.clearing))
        }
        if plan.variance != 0 {
            lines.push(line(
                variance,
                (-plan.variance).max(0),
                plan.variance.max(0),
            ))
        }
    } else {
        let original = invoice
            .lines
            .iter()
            .find(|l| l.debit != "0" && l.account_id != invoice.account_id.to_string())
            .ok_or_else(|| {
                ApiProblem::conflict(
                    "원청구의 차변 계정을 확인할 수 없습니다.",
                    "RETURN_INVOICE_UNKNOWN",
                )
            })?;
        lines.push(FinanceLine {
            account_id: original.account_id.clone(),
            debit: "0".into(),
            credit: plan.payable.to_string(),
        });
    }
    let note = create_posted_journal(
        tx,
        PostingDetails {
            id: Uuid::new_v4(),
            posting_date: posting.posting_date,
            description: format!("매입 반품 {} / {}", posting.number, invoice.reference),
        },
        &lines,
    )
    .await?;
    sqlx::query!(
        "INSERT INTO purchase_debit_notes(id,return_id,invoice_id,quantity,unit_price,amount,applied)
         VALUES($1,$2,$3,$4,$5::text::numeric,$6::text::numeric,$7::text::numeric)",
        note.id,
        posting.header_id,
        invoice.id,
        posting.quantity,
        invoice.unit_price,
        plan.payable.to_string(),
        plan.applied.to_string()
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 기존 매입채무에 미결 잔액까지 상계한다. 이미 지급한 금액은 다시 상계하지 않는다.
    sqlx::query!(
        "UPDATE finance_open_items SET credited=$2::text::numeric,row_version=$3 WHERE id=$1",
        invoice.id,
        (credited + plan.applied).to_string(),
        version::next(invoice.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut audit = AuditEvent::new(actor, "purchase.return.debit-note", AuditOutcome::Success);
    audit.subject_ids = vec![
        note.id.to_string(),
        posting.header_id.to_string(),
        invoice.id.to_string(),
    ];
    audit.changed_fields = vec!["ledger".to_owned(), "credited".to_owned()];
    audit::write(tx, audit).await?;
    Ok(note.id)
}

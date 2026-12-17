//! 원천 수불과 같은 조직 잠금, 같은 트랜잭션에서 출고 원가를 먼저 배정한다.
use std::collections::BTreeMap;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    money::Money,
    time::business_date,
};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use time::{Date, OffsetDateTime};
use uuid::Uuid;

use super::conflict;
use crate::{
    inventory::{
        InventoryAccountMapping, InventoryAccountingSource, InventoryKind,
        post_inventory_accounting,
    },
    posting::{PostingDetails, assert_posting_open},
    won,
};

pub type InventoryNumber = Money;

#[derive(Debug, Clone)]
pub struct ValuationSettings {
    pub org_id: Uuid,
    pub inventory_account_id: Uuid,
    pub received_not_billed_account_id: Uuid,
    pub cogs_account_id: Uuid,
    pub adjustment_account_id: Uuid,
    pub price_variance_account_id: Uuid,
    pub reference: String,
    pub opening_journal_id: Option<Uuid>,
    pub opened_date: Date,
    pub opened_at: OffsetDateTime,
    pub opened_by: Uuid,
}

impl ValuationSettings {
    fn mapping(&self) -> InventoryAccountMapping {
        InventoryAccountMapping {
            inventory_account_id: Some(self.inventory_account_id),
            received_not_billed_account_id: Some(self.received_not_billed_account_id),
            cogs_account_id: Some(self.cogs_account_id),
            adjustment_account_id: Some(self.adjustment_account_id),
            price_variance_account_id: Some(self.price_variance_account_id),
        }
    }
}

#[derive(Debug, Clone)]
pub struct StockEntryRef {
    pub id: Uuid,
    pub kind: String,
    pub created_at: OffsetDateTime,
}

#[derive(Debug, Clone)]
pub struct ValuationLeg {
    pub id: Uuid,
    pub item_id: Uuid,
    pub warehouse_id: Uuid,
    pub quantity: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptValuation {
    #[schema(pattern = r"^\d{1,16}(\.\d{1,6})?$")]
    pub unit_cost: String,
    #[schema(min_length = 1, max_length = 200)]
    pub reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub zero_cost: Option<bool>,
}

fn invalid(message: &str) -> ApiProblem {
    ApiProblem::new(
        StatusCode::BAD_REQUEST,
        "INVALID_INVENTORY_VALUATION",
        message,
    )
}

pub async fn valuation_settings(
    tx: &mut Tx,
    org_id: Uuid,
) -> Result<Option<ValuationSettings>, ApiProblem> {
    sqlx::query_as!(
        ValuationSettings,
        "SELECT org_id,inventory_account_id,received_not_billed_account_id,cogs_account_id,adjustment_account_id,
                price_variance_account_id,reference,opening_journal_id,opened_date,opened_at,opened_by
         FROM inventory_valuation_settings WHERE org_id=$1",
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Serialize)]
struct Movement {
    movement_id: Uuid,
    item_id: Uuid,
    warehouse_id: Uuid,
    amount: String,
    quantity_after: String,
    amount_after: String,
}

struct Balance {
    amount: i128,
    quantity_after: String,
    negative: bool,
    empty: bool,
    outgoing_cost: i128,
    receipt_cost: i128,
}

// 수량 numeric(30,6)과 금액 numeric(24,0)의 곱은 Decimal 한도를 넘을 수 있다.
// 양수 출고 원가는 div(2 * 금액 * 출고량 + 재고량, 2 * 재고량)으로 0.5원부터 올린다.
async fn balance(
    tx: &mut Tx,
    org: Uuid,
    leg: &ValuationLeg,
    receipt: Option<&ReceiptValuation>,
) -> Result<Balance, ApiProblem> {
    let row = sqlx::query!(
        r#"WITH before_change AS (
              SELECT coalesce(sum(quantity),0) AS qty,coalesce(sum(amount),0) AS amount,
                     $4::text::numeric AS delta
              FROM inventory_valuation_balances WHERE org_id=$1 AND item_id=$2 AND warehouse_id=$3
           )
           SELECT amount::text AS "amount!",(qty+delta)::text AS "after!",
                  qty+delta<0 AS "negative!",qty+delta=0 AS "empty!",
                  CASE WHEN delta<0 AND qty+delta>=0 THEN div(2*amount*abs(delta)+qty,2*qty)
                       ELSE 0 END::text AS "outgoing!",
                  round(delta*coalesce($5::text::numeric,0))::text AS "receipt!"
           FROM before_change"#,
        org,
        leg.item_id,
        leg.warehouse_id,
        leg.quantity,
        receipt.map(|r| r.unit_cost.as_str())
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(Balance {
        amount: won(&row.amount)?,
        quantity_after: row.after,
        negative: row.negative,
        empty: row.empty,
        outgoing_cost: won(&row.outgoing)?,
        receipt_cost: won(&row.receipt)?,
    })
}

async fn record(
    tx: &mut Tx,
    org: Uuid,
    leg: &ValuationLeg,
    before: Balance,
    value: i128,
) -> Result<Movement, ApiProblem> {
    let amount = before.amount + value;
    if before.negative || amount < 0 || (before.empty && amount != 0) {
        return Err(conflict("평가 잔액이 수량 원장과 일치하지 않습니다."));
    }
    let amount_after = amount.to_string();
    sqlx::query!(
        "INSERT INTO inventory_valuation_balances (org_id,item_id,warehouse_id,quantity,amount)
         VALUES ($1,$2,$3,$4::text::numeric,$5::text::numeric)
         ON CONFLICT(org_id,item_id,warehouse_id) DO UPDATE
         SET quantity=excluded.quantity,amount=excluded.amount",
        org,
        leg.item_id,
        leg.warehouse_id,
        before.quantity_after,
        amount_after
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(Movement {
        movement_id: leg.id,
        item_id: leg.item_id,
        warehouse_id: leg.warehouse_id,
        amount: value.to_string(),
        quantity_after: before.quantity_after,
        amount_after,
    })
}

async fn reconcile(tx: &mut Tx, org: Uuid, changes: &[Movement]) -> Result<(), ApiProblem> {
    let mismatch = sqlx::query_scalar!(
        r#"WITH touched AS (
            SELECT DISTINCT item_id,warehouse_id FROM jsonb_to_recordset($1::jsonb)
              AS t(item_id uuid,warehouse_id uuid)
           )
           SELECT EXISTS(
              SELECT 1 FROM touched t LEFT JOIN inventory_valuation_balances b
                ON b.org_id=$2 AND b.item_id=t.item_id AND b.warehouse_id=t.warehouse_id
              WHERE coalesce(b.quantity,0)<>(SELECT coalesce(sum(m.quantity),0) FROM stock_movements m
                                           WHERE m.item_id=t.item_id AND m.warehouse_id=t.warehouse_id)
           ) AS "mismatch!""#,
        json!(changes),
        org
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if mismatch {
        return Err(conflict("평가 잔액과 실제 재고 수량을 대사하세요."));
    }
    Ok(())
}

fn kind(raw: &str) -> InventoryKind {
    match raw {
        "SALES_ISSUE" => InventoryKind::Sale,
        "SALES_RETURN" => InventoryKind::SaleReturn,
        "PURCHASE_RETURN" => InventoryKind::PurchaseReturn,
        "PURCHASE_RECEIPT" => InventoryKind::PurchaseReceipt,
        "SCRAP" => InventoryKind::Scrap,
        "RECEIPT" => InventoryKind::Receipt,
        "ISSUE" => InventoryKind::Issue,
        _ => InventoryKind::NoGl,
    }
}

fn restored(
    costs: Option<&BTreeMap<Uuid, Money>>,
    item: Uuid,
    message: &str,
) -> Result<i128, ApiProblem> {
    let amount = costs
        .and_then(|m| m.get(&item))
        .ok_or_else(|| conflict(message))?;
    won(&amount.normalize().to_string())
}

#[allow(clippy::too_many_arguments)]
pub async fn post_inventory_valuation(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    entry: StockEntryRef,
    legs: &[ValuationLeg],
    receipt: Option<&ReceiptValuation>,
    return_costs: Option<&BTreeMap<Uuid, Money>>,
    loss_account_id: Option<Uuid>,
) -> Result<(), ApiProblem> {
    let posting_date = business_date(entry.created_at);
    let accounting = kind(&entry.kind);
    let receives = matches!(
        accounting,
        InventoryKind::Receipt | InventoryKind::PurchaseReceipt
    );
    let returning = accounting == InventoryKind::SaleReturn;
    let purchase_return = accounting == InventoryKind::PurchaseReturn;
    let Some(config) = valuation_settings(tx, org_id).await? else {
        if receipt.is_some() || loss_account_id.is_some() {
            return Err(invalid("먼저 이 조직의 재고평가를 개시하세요."));
        }
        if returning || purchase_return {
            assert_posting_open(tx, &[posting_date]).await?;
        }
        return Ok(());
    };
    if receives && receipt.is_none() {
        return Err(invalid("입고 단가와 근거를 입력하세요."));
    }
    if !receives && receipt.is_some() {
        return Err(invalid("이 수불 유형에는 입고 단가를 입력할 수 없습니다."));
    }
    if posting_date < config.opened_date {
        return Err(conflict(
            "재고평가 개시일 이전에는 평가 전기할 수 없습니다.",
        ));
    }

    let (outward, inward): (Vec<_>, Vec<_>) =
        legs.iter().partition(|leg| leg.quantity.starts_with('-'));
    if matches!(
        entry.kind.as_str(),
        "PRODUCTION" | "SUBCONTRACT_RECEIPT" | "REWORK"
    ) && inward.len() != 1
    {
        return Err(invalid(
            "생산 또는 외주 입고 전표에는 완제품 한 행이 필요합니다.",
        ));
    }
    let mut by_item = BTreeMap::<Uuid, i128>::new();
    let (mut outgoing, mut incoming, mut clearing) = (0i128, 0i128, 0i128);
    let mut changes = Vec::with_capacity(legs.len());
    for leg in outward {
        let before = balance(tx, org_id, leg, None).await?;
        if before.negative {
            return Err(conflict("평가 잔액과 실제 재고 수량을 대사하세요."));
        }
        let mut cost = if before.empty {
            before.amount
        } else {
            before.outgoing_cost
        };
        if purchase_return {
            let original = restored(
                return_costs,
                leg.item_id,
                "원입고 평가원가를 확인할 수 없습니다.",
            )?;
            clearing += original;
            if !before.empty {
                cost = before.amount.min(original);
            }
        }
        outgoing += cost;
        *by_item.entry(leg.item_id).or_default() += cost;
        changes.push(record(tx, org_id, leg, before, -cost).await?);
    }
    for leg in inward {
        let before = balance(tx, org_id, leg, receipt).await?;
        let value = if let Some(r) = receipt {
            if before.receipt_cost == 0 && r.zero_cost != Some(true) {
                return Err(invalid(
                    "입고 수량과 단가로 계산한 재고금액은 1원 이상이어야 합니다.",
                ));
            }
            before.receipt_cost
        } else if returning {
            restored(
                return_costs,
                leg.item_id,
                "원출고 평가원가를 확인할 수 없습니다.",
            )?
        } else if matches!(
            entry.kind.as_str(),
            "TRANSFER" | "SUBCONTRACT_SEND" | "QUARANTINE" | "QUARANTINE_RELEASE"
        ) {
            by_item
                .remove(&leg.item_id)
                .ok_or_else(|| conflict("이동 입고와 대응하는 출고 원가가 없습니다."))?
        } else {
            outgoing
        };
        incoming += value;
        changes.push(record(tx, org_id, leg, before, value).await?);
    }
    if accounting == InventoryKind::NoGl && incoming != outgoing {
        return Err(conflict("입출고 원가 합계가 일치하지 않습니다."));
    }
    reconcile(tx, org_id, &changes).await?;
    let journal = post_inventory_accounting(
        tx,
        actor,
        InventoryAccountingSource {
            details: PostingDetails {
                id: entry.id,
                posting_date,
                description: format!("재고평가 {} {}", entry.kind, entry.id),
            },
            kind: accounting,
            amount: Money::from(if receives || returning {
                incoming
            } else {
                outgoing
            }),
            accounts: config.mapping(),
            loss_account_id,
            clearing_amount: purchase_return.then(|| Money::from(clearing)),
        },
    )
    .await?;
    sqlx::query!(
        "INSERT INTO inventory_valuation_movements
           (movement_id,org_id,journal_id,amount,quantity_after,amount_after,reference,input_unit_cost)
         SELECT movement_id,$1,$2,amount,quantity_after,amount_after,$3,$4::text::numeric
         FROM jsonb_to_recordset($5::jsonb) AS r(movement_id uuid,amount numeric,quantity_after numeric,amount_after numeric)",
        org_id,
        journal.map(|j| j.id),
        receipt.map(|r| r.reference.as_str()),
        receipt.map(|r| r.unit_cost.as_str()),
        json!(changes)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

//! 생산, 구매, 영업과 외주 전기가 공유하는 수량 원장.
use std::collections::{BTreeMap, HashMap, HashSet};

use ax_finance::{inventory::lock_inventory, valuation::post_inventory_valuation};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    money::Money,
};
use serde::Serialize;
use serde_json::json;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    LotAllocation, ReceiptValuation, StockEntryRef, ValuationLeg, conflict, invalid,
    lot_post::write_lot_movements,
    quantity::{decimal, scaled},
};

#[derive(Debug, Clone, Default)]
pub struct EntryDetails {
    pub kind: String,
    pub order_id: Option<Uuid>,
    pub purchase_receipt_id: Option<Uuid>,
    pub sales_delivery_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StockLine {
    pub item_id: Uuid,
    pub warehouse_id: Uuid,
    pub quantity: String,
}

// 같은 품목과 창고라도 출고와 입고는 상계하지 않는다. 첫 등장 순서도 유지한다.
fn merge(lines: &[StockLine]) -> Result<Vec<StockLine>, ApiProblem> {
    let mut index = HashMap::new();
    let mut rows: Vec<(Uuid, Uuid, i128)> = Vec::new();
    for line in lines {
        let change = scaled(&line.quantity)?;
        if change == 0 {
            return Err(invalid("자재 수량은 소수점 여섯 자리 이내로 입력하세요."));
        }
        let key = (line.item_id, line.warehouse_id, change < 0);
        let pos = *index.entry(key).or_insert_with(|| {
            rows.push((line.item_id, line.warehouse_id, 0));
            rows.len() - 1
        });
        rows[pos].2 = rows[pos]
            .2
            .checked_add(change)
            .ok_or_else(ApiProblem::internal)?;
    }
    Ok(rows
        .into_iter()
        .map(|(item_id, warehouse_id, value)| StockLine {
            item_id,
            warehouse_id,
            quantity: decimal(value),
        })
        .collect())
}

#[allow(clippy::too_many_arguments)]
pub async fn post_entry(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    details: EntryDetails,
    lines: &[StockLine],
    valuation: Option<&ReceiptValuation>,
    lots: Option<&[LotAllocation]>,
    return_costs: Option<&BTreeMap<Uuid, Money>>,
    loss_account_id: Option<Uuid>,
) -> Result<StockEntryRef, ApiProblem> {
    let merged = merge(lines)?;
    if merged.is_empty() {
        return Err(ApiProblem::internal());
    }
    let data = json!(merged);
    let short = sqlx::query_scalar!(
        r#"SELECT EXISTS(
             SELECT 1 FROM jsonb_to_recordset($1::jsonb) AS l(item_id uuid,warehouse_id uuid,quantity numeric)
             WHERE l.quantity<0 AND l.quantity+(SELECT coalesce(sum(m.quantity),0) FROM stock_movements m
                WHERE m.item_id=l.item_id AND m.warehouse_id=l.warehouse_id)<0
           ) AS "short!""#,
        data
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if short {
        return Err(conflict("창고의 재고 수량이 부족합니다."));
    }
    let row = sqlx::query!(
        "INSERT INTO stock_entries(org_id,kind,order_id,purchase_receipt_id,sales_delivery_id,created_at)
         VALUES ($1,$2,$3,$4,$5,date_trunc('milliseconds',$6::timestamptz)) RETURNING id,created_at",
        org_id,
        details.kind,
        details.order_id,
        details.purchase_receipt_id,
        details.sales_delivery_id,
        OffsetDateTime::now_utc()
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let legs = sqlx::query_as!(
        ValuationLeg,
        r#"INSERT INTO stock_movements(entry_id,item_id,warehouse_id,quantity)
           SELECT $1,item_id,warehouse_id,quantity FROM jsonb_to_recordset($2::jsonb)
             AS l(item_id uuid,warehouse_id uuid,quantity numeric)
           RETURNING id,item_id,warehouse_id,quantity::text AS "quantity!""#,
        row.id,
        data
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let entry = StockEntryRef {
        id: row.id,
        kind: details.kind,
        created_at: row.created_at,
    };
    write_lot_movements(tx, org_id, &entry, &legs, lots.unwrap_or_default()).await?;
    post_inventory_valuation(
        tx,
        actor,
        org_id,
        entry.clone(),
        &legs,
        valuation,
        return_costs,
        loss_account_id,
    )
    .await?;
    Ok(entry)
}

pub async fn require_warehouses(tx: &mut Tx, org_id: Uuid, ids: &[Uuid]) -> Result<(), ApiProblem> {
    let count = sqlx::query_scalar!(
        r#"SELECT count(*) AS "n!" FROM manufacturing_warehouses
           WHERE org_id=$1 AND id=ANY($2::uuid[]) AND custody_supplier_id IS NULL AND NOT quarantine"#,
        org_id,
        ids
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if count as usize != ids.iter().collect::<HashSet<_>>().len() {
        return Err(invalid("이 조직에 등록된 창고를 선택하세요."));
    }
    Ok(())
}

pub(super) async fn item_for_code(
    tx: &mut Tx,
    org_id: Uuid,
    code: &str,
    unit: &str,
) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM manufacturing_items WHERE org_id=$1 AND code=$2 AND unit=$3",
        org_id,
        code,
        unit
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 같은 품목 코드와 단위의 재고 품목을 등록하세요."))
}

#[derive(Debug, Clone, Copy)]
pub enum SubcontractMove {
    Send,
    Receipt,
}

#[allow(clippy::too_many_arguments)]
pub async fn post_subcontract_stock(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    supplier_id: Uuid,
    custody_id: Uuid,
    kind: SubcontractMove,
    lines: &[StockLine],
    lots: Option<&[LotAllocation]>,
) -> Result<StockEntryRef, ApiProblem> {
    lock_inventory(tx, org_id).await?;
    sqlx::query_scalar!(
        "SELECT id FROM manufacturing_warehouses WHERE id=$1 AND org_id=$2 AND custody_supplier_id=$3",
        custody_id,
        org_id,
        supplier_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("외주 발주의 수탁 창고를 찾을 수 없습니다."))?;
    let warehouses = lines
        .iter()
        .map(|l| l.warehouse_id)
        .filter(|id| *id != custody_id)
        .collect::<Vec<_>>();
    require_warehouses(tx, org_id, &warehouses).await?;
    let kind = match kind {
        SubcontractMove::Send => "SUBCONTRACT_SEND",
        SubcontractMove::Receipt => "SUBCONTRACT_RECEIPT",
    };
    post_entry(
        tx,
        actor,
        org_id,
        EntryDetails {
            kind: kind.into(),
            ..Default::default()
        },
        lines,
        None,
        lots,
        None,
        None,
    )
    .await
}

#[derive(Debug, Clone)]
pub struct SalesIssueLine {
    pub code: String,
    pub unit: String,
    pub quantity: String,
}

pub async fn post_sales_issue(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    delivery_id: Uuid,
    warehouse_id: Uuid,
    lines: &[SalesIssueLine],
    lots: Option<&[LotAllocation]>,
) -> Result<StockEntryRef, ApiProblem> {
    lock_inventory(tx, org_id).await?;
    require_warehouses(tx, org_id, &[warehouse_id]).await?;
    if lines.is_empty() {
        return Err(invalid("납품 품목을 선택하세요."));
    }
    let mut stock = Vec::new();
    for line in lines {
        let quantity = scaled(&line.quantity)?;
        if quantity <= 0 {
            return Err(invalid("납품 수량은 0보다 커야 합니다."));
        }
        let item_id = item_for_code(tx, org_id, &line.code, &line.unit).await?;
        stock.push(StockLine {
            item_id,
            warehouse_id,
            quantity: decimal(-quantity),
        });
    }
    post_entry(
        tx,
        actor,
        org_id,
        EntryDetails {
            kind: "SALES_ISSUE".into(),
            sales_delivery_id: Some(delivery_id),
            ..Default::default()
        },
        &stock,
        None,
        lots,
        None,
        None,
    )
    .await
}

#[derive(Debug, Clone)]
pub struct ReturnStockLine {
    pub item_id: Uuid,
    pub quantity: String,
    pub cost: Option<Money>,
}

pub async fn post_sales_return_stock(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    warehouse_id: Uuid,
    lines: &[ReturnStockLine],
    lots: Option<&[LotAllocation]>,
) -> Result<StockEntryRef, ApiProblem> {
    lock_inventory(tx, org_id).await?;
    require_warehouses(tx, org_id, &[warehouse_id]).await?;
    let mut costs = BTreeMap::new();
    let mut stock = Vec::new();
    for row in lines {
        if let Some(amount) = row.cost {
            let cost = costs.entry(row.item_id).or_insert(Money::ZERO);
            *cost = cost.checked_add(amount).ok_or_else(ApiProblem::internal)?;
        }
        stock.push(StockLine {
            item_id: row.item_id,
            warehouse_id,
            quantity: row.quantity.clone(),
        });
    }
    post_entry(
        tx,
        actor,
        org_id,
        EntryDetails {
            kind: "SALES_RETURN".into(),
            ..Default::default()
        },
        &stock,
        None,
        lots,
        Some(&costs),
        None,
    )
    .await
}

#[derive(Debug, Clone)]
pub struct PurchaseReturnLine {
    pub item_id: Uuid,
    pub warehouse_id: Uuid,
    pub quantity: i32,
    pub cost: Option<Money>,
}

pub async fn post_purchase_return_stock(
    tx: &mut Tx,
    actor: &Actor,
    org_id: Uuid,
    line: PurchaseReturnLine,
    lots: Option<&[LotAllocation]>,
) -> Result<StockEntryRef, ApiProblem> {
    lock_inventory(tx, org_id).await?;
    let costs = line.cost.map(|cost| BTreeMap::from([(line.item_id, cost)]));
    let stock = StockLine {
        item_id: line.item_id,
        warehouse_id: line.warehouse_id,
        quantity: format!("-{}", line.quantity),
    };
    post_entry(
        tx,
        actor,
        org_id,
        EntryDetails {
            kind: "PURCHASE_RETURN".into(),
            ..Default::default()
        },
        &[stock],
        None,
        lots,
        costs.as_ref(),
        None,
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    #[test]
    fn movement_merge_separates_directions_and_preserves_precision() {
        let line = |raw: &str| StockLine {
            item_id: Uuid::nil(),
            warehouse_id: Uuid::nil(),
            quantity: raw.into(),
        };
        let rows = merge(&[
            line("-1.000000"),
            line("1"),
            line("-999999999999.111111"),
            line("0.000001"),
        ])
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].quantity, "-1000000000000.111111");
        assert_eq!(rows[1].quantity, "1.000001");
        assert!(merge(&[line("0.0000001")]).is_err());
    }
}

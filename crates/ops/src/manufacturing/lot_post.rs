//! LOT 개시 수량, 이동 내역과 생산 계보를 수량 원장과 같은 트랜잭션에서 대사한다.
use std::collections::{HashMap, HashSet};

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::{business_date, iso_date},
    validate::parse_id,
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::json;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    LotAllocation, LotMetadata, StockEntryRef, ValuationLeg,
    quantity::{decimal, scaled},
};

pub fn lot_invalid(message: &str) -> ApiProblem {
    ApiProblem::new(StatusCode::BAD_REQUEST, "INVALID_LOT_ALLOCATION", message)
}

pub fn lot_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "LOT_ALLOCATION_CONFLICT")
}

pub async fn create_lot(
    tx: &mut Tx,
    org_id: Uuid,
    item_id: Uuid,
    lot: &LotMetadata,
    today: &str,
) -> Result<Uuid, ApiProblem> {
    if lot.manufactured_on.as_str() > today {
        return Err(lot_invalid("제조일을 미래로 입력할 수 없습니다."));
    }
    // 배포한 작업지시가 예약한 번호는 그 작업지시의 입고만 쓴다.
    sqlx::query_scalar!(
        "INSERT INTO inventory_lots (org_id,item_id,code,manufactured_on,expires_on)
         SELECT $1::uuid,$2::uuid,$3::text,$4::text::date,$5::text::date
         WHERE NOT EXISTS(SELECT 1 FROM mes_orders WHERE item_id=$2 AND lot_code=$3 AND closed_at IS NULL)
         ON CONFLICT DO NOTHING RETURNING id",
        org_id,
        item_id,
        lot.code,
        lot.manufactured_on,
        lot.expires_on
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| lot_conflict("같은 품목에 이미 등록된 로트번호입니다."))
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LotStock {
    pub lot_id: Uuid,
    pub warehouse_id: Uuid,
    pub quantity: String,
}

pub async fn lot_quantities(
    tx: &mut Tx,
    org_id: Uuid,
    lot_ids: Option<&[Uuid]>,
    warehouse_ids: Option<&[Uuid]>,
) -> Result<Vec<LotStock>, ApiProblem> {
    sqlx::query_as!(
        LotStock,
        r#"WITH quantities AS (
             SELECT o.lot_id,o.warehouse_id,o.quantity FROM inventory_lot_openings o
             UNION ALL
             SELECT m.lot_id,s.warehouse_id,m.quantity FROM inventory_lot_movements m
               JOIN stock_movements s ON s.id=m.movement_id
           )
           SELECT q.lot_id AS "lot_id!",q.warehouse_id AS "warehouse_id!",sum(q.quantity)::text AS "quantity!"
           FROM quantities q JOIN inventory_lots l ON q.lot_id=l.id
           WHERE l.org_id=$1 AND ($2::uuid[] IS NULL OR l.id=ANY($2))
             AND ($3::uuid[] IS NULL OR q.warehouse_id=ANY($3))
           GROUP BY q.lot_id,q.warehouse_id HAVING sum(q.quantity)<>0"#,
        org_id,
        lot_ids,
        warehouse_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Debug, Clone, Copy)]
pub enum LotDirection {
    Upstream,
    Downstream,
}

pub async fn lot_closure(
    tx: &mut Tx,
    org_id: Uuid,
    root_id: Uuid,
    direction: LotDirection,
) -> Result<Vec<Uuid>, ApiProblem> {
    let upstream = matches!(direction, LotDirection::Upstream);
    sqlx::query_scalar!(
        r#"WITH RECURSIVE genealogy(id) AS (
             SELECT $1::uuid UNION
             SELECT CASE WHEN $3::boolean THEN l.source_lot_id ELSE l.target_lot_id END
             FROM inventory_lot_links l JOIN genealogy g
               ON (CASE WHEN $3 THEN l.target_lot_id ELSE l.source_lot_id END)=g.id
             JOIN stock_entries e ON e.id=l.entry_id WHERE e.org_id=$2
           ) SELECT id AS "id!" FROM genealogy WHERE id<>$1 ORDER BY id"#,
        root_id,
        org_id,
        upstream
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub async fn closed_production_lots(
    tx: &mut Tx,
    org_id: Uuid,
    lot_ids: &[Uuid],
) -> Result<HashSet<Uuid>, ApiProblem> {
    if lot_ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query_scalar!(
        "SELECT DISTINCT m.lot_id FROM inventory_lot_movements m
         JOIN stock_movements s ON s.id=m.movement_id JOIN stock_entries e ON e.id=s.entry_id
         WHERE e.org_id=$1 AND m.lot_id=ANY($2::uuid[]) AND m.quantity<0
           AND e.kind IN ('SALES_ISSUE','ISSUE','PRODUCTION','SUBCONTRACT_RECEIPT')",
        org_id,
        lot_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(rows.into_iter().collect())
}

async fn lot_id(
    tx: &mut Tx,
    org: Uuid,
    item: Uuid,
    allocation: &LotAllocation,
    today: &str,
    entry: &StockEntryRef,
) -> Result<Uuid, ApiProblem> {
    if let Some(new) = &allocation.new_lot {
        return create_lot(tx, org, item, new, today).await;
    }
    let missing = || lot_invalid("같은 조직과 품목에 등록된 로트를 선택하세요.");
    let id = parse_id(allocation.lot_id.as_deref().ok_or_else(missing)?)?;
    let row = sqlx::query!(
        "SELECT expires_on::text AS expires_on FROM inventory_lots WHERE id=$1 AND org_id=$2 AND item_id=$3",
        id,
        org,
        item
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    if allocation.direction == "OUT"
        && row.expires_on.as_deref().is_some_and(|d| d < today)
        && matches!(
            entry.kind.as_str(),
            "SALES_ISSUE" | "PRODUCTION" | "SUBCONTRACT_SEND" | "SUBCONTRACT_RECEIPT"
        )
        && !fed(tx, entry.id, id).await?
    {
        return Err(lot_invalid(
            "유효기한이 지난 로트를 납품하거나 생산에 사용할 수 없습니다.",
        ));
    }
    Ok(id)
}

/// MES 작업은 투입할 때 유효기한을 확인했다. 입고를 늦게 전기해도 그 판정을 따른다.
async fn fed(tx: &mut Tx, entry: Uuid, lot: Uuid) -> Result<bool, ApiProblem> {
    sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM stock_entries s JOIN mes_operations p ON p.order_id=s.order_id
             JOIN mes_live_events e ON e.operation_id=p.job_card_id WHERE s.id=$1 AND e.lot_id=$2) AS "fed!""#,
        entry,
        lot
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

type Allocation = (Uuid, i128);

async fn allocations(
    tx: &mut Tx,
    org: Uuid,
    entry: &StockEntryRef,
    legs: &[&ValuationLeg],
    submitted: &[LotAllocation],
) -> Result<HashMap<Uuid, Vec<Allocation>>, ApiProblem> {
    let transfer = matches!(
        entry.kind.as_str(),
        "TRANSFER" | "SUBCONTRACT_SEND" | "QUARANTINE" | "QUARANTINE_RELEASE"
    );
    let today = iso_date(business_date(entry.created_at));
    let mut allocations = HashMap::<Uuid, Vec<Allocation>>::new();
    let expected: HashMap<_, _> = legs
        .iter()
        .map(|leg| {
            let direction = if leg.quantity.starts_with('-') {
                "OUT"
            } else {
                "IN"
            };
            (
                (
                    leg.item_id.to_string(),
                    leg.warehouse_id.to_string(),
                    direction,
                ),
                *leg,
            )
        })
        .collect();
    for row in submitted {
        let key = (
            row.item_id.clone(),
            row.warehouse_id.clone(),
            row.direction.as_str(),
        );
        let leg = expected
            .get(&key)
            .filter(|_| !transfer || row.direction != "IN")
            .ok_or_else(|| {
                lot_invalid("전표의 추적 품목, 창고, 입출고 구분과 일치하는 로트만 입력하세요.")
            })?;
        let id = lot_id(tx, org, leg.item_id, row, &today, entry).await?;
        let rows = allocations.entry(leg.id).or_default();
        if rows.iter().any(|(existing, _)| *existing == id) {
            return Err(lot_invalid(
                "같은 수불 행에 로트를 중복 배부할 수 없습니다.",
            ));
        }
        rows.push((id, scaled(&row.quantity)?));
    }
    if transfer {
        for leg in legs.iter().filter(|leg| !leg.quantity.starts_with('-')) {
            let source = legs
                .iter()
                .find(|s| s.item_id == leg.item_id && s.quantity.starts_with('-'))
                .ok_or_else(|| lot_invalid("이동 입고와 대응하는 출고 로트가 없습니다."))?;
            let rows = allocations.get(&source.id).cloned().unwrap_or_default();
            allocations.insert(leg.id, rows);
        }
    }
    Ok(allocations)
}

#[derive(Serialize)]
struct Movement {
    lot_id: Uuid,
    movement_id: Uuid,
    quantity: String,
}

pub async fn write_lot_movements(
    tx: &mut Tx,
    org_id: Uuid,
    entry: &StockEntryRef,
    legs: &[ValuationLeg],
    submitted: &[LotAllocation],
) -> Result<(), ApiProblem> {
    let ids = legs.iter().map(|l| l.item_id).collect::<Vec<_>>();
    let tracked = sqlx::query_scalar!(
        "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND item_id=ANY($2::uuid[])",
        org_id,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .collect::<HashSet<_>>();
    let legs = legs
        .iter()
        .filter(|l| tracked.contains(&l.item_id))
        .collect::<Vec<_>>();
    if legs.is_empty() && submitted.is_empty() {
        return Ok(());
    }
    let mut assigned = allocations(tx, org_id, entry, &legs, submitted).await?;
    let production = matches!(
        entry.kind.as_str(),
        "PRODUCTION" | "SUBCONTRACT_RECEIPT" | "REWORK"
    );
    let mut changes = Vec::new();
    let mut inputs = HashSet::new();
    let mut outputs = HashSet::new();
    for leg in legs {
        let qty = scaled(&leg.quantity)?;
        let rows = assigned.remove(&leg.id).unwrap_or_default();
        if qty.abs() != rows.iter().map(|r| r.1).sum::<i128>() {
            return Err(lot_invalid(
                "로트별 배부 수량의 합계를 수불 수량과 일치시키세요.",
            ));
        }
        if qty < 0 {
            let lots = rows.iter().map(|r| r.0).collect::<Vec<_>>();
            let balances =
                lot_quantities(tx, org_id, Some(&lots), Some(&[leg.warehouse_id])).await?;
            for &(id, units) in &rows {
                let available = balances
                    .iter()
                    .find(|b| b.lot_id == id)
                    .map(|b| scaled(&b.quantity))
                    .transpose()?;
                if available.is_none_or(|held| held < units) {
                    return Err(lot_conflict("선택한 창고의 로트 재고 수량이 부족합니다."));
                }
                inputs.insert(id);
            }
        } else {
            if production && rows.len() != 1 {
                return Err(lot_invalid(
                    "생산 및 외주 입고 실적의 완제품은 한 로트로 배부하세요.",
                ));
            }
            outputs.extend(rows.iter().map(|r| r.0));
        }
        for (lot_id, amount) in rows {
            changes.push(Movement {
                lot_id,
                movement_id: leg.id,
                quantity: decimal(if qty < 0 { -amount } else { amount }),
            });
        }
    }
    let outputs = outputs.into_iter().collect::<Vec<_>>();
    if production
        && !closed_production_lots(tx, org_id, &outputs)
            .await?
            .is_empty()
    {
        return Err(lot_conflict(
            "출고 또는 소모한 로트에는 생산 실적을 합산할 수 없습니다.",
        ));
    }
    sqlx::query!(
        "INSERT INTO inventory_lot_movements (lot_id,movement_id,quantity)
         SELECT lot_id,movement_id,quantity FROM jsonb_to_recordset($1::jsonb) AS m(lot_id uuid,movement_id uuid,quantity numeric)",
        json!(changes)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if production && !inputs.is_empty() && !outputs.is_empty() {
        for &target in &outputs {
            let downstream = lot_closure(tx, org_id, target, LotDirection::Downstream).await?;
            if inputs.contains(&target) || downstream.iter().any(|id| inputs.contains(id)) {
                return Err(lot_invalid(
                    "생산 로트에 순환 추적 관계를 등록할 수 없습니다.",
                ));
            }
        }
        let sources = inputs.into_iter().collect::<Vec<_>>();
        sqlx::query!(
            "INSERT INTO inventory_lot_links(entry_id,source_lot_id,target_lot_id)
             SELECT $1,src,dst FROM unnest($2::uuid[]) AS i(src) CROSS JOIN unnest($3::uuid[]) AS o(dst)",
            entry.id,
            &sources,
            &outputs
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(())
}

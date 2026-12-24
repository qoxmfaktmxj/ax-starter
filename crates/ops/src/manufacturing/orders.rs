//! BOM, 공정 라우팅, 작업지시와 생산 실적.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    validate::parse_id,
    version,
};
use serde_json::json;
use sqlx::types::Json;
use std::collections::HashSet;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    EntryDetails, LotAllocation, Material, Operation, StockLine, conflict, invalid, post_entry,
    quantity::{consumption, decimal, scaled},
    require_warehouses,
};

pub(super) async fn bom(
    tx: &mut Tx,
    org: Uuid,
    code: &str,
    product: &str,
    materials: &[Material],
) -> Result<Uuid, ApiProblem> {
    let ids = std::iter::once(product)
        .chain(materials.iter().map(|m| m.item_id.as_str()))
        .collect::<HashSet<_>>();
    if ids.len() != materials.len() + 1 {
        return Err(invalid(
            "완제품과 구성 자재는 서로 달라야 하며 자재를 중복 입력할 수 없습니다.",
        ));
    }
    let ids = ids
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let found = sqlx::query_scalar!(
        "SELECT id FROM manufacturing_items WHERE org_id=$1 AND id=ANY($2::uuid[])",
        org,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if found.len() != ids.len() {
        return Err(invalid("이 조직에 등록된 완제품과 자재를 선택하세요."));
    }
    sqlx::query_scalar!(
        "INSERT INTO manufacturing_boms(org_id,code,product_id,materials)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
        org,
        code,
        parse_id(product)?,
        json!(materials)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 등록된 BOM 코드입니다."))
}

async fn require_bom(tx: &mut Tx, org: Uuid, id: Uuid) -> Result<(), ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM manufacturing_boms WHERE id=$1 AND org_id=$2",
        id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 등록된 BOM을 선택하세요."))?;
    Ok(())
}

pub(super) async fn routing(
    tx: &mut Tx,
    org: Uuid,
    code: &str,
    bom_id: Uuid,
    operations: &[Operation],
) -> Result<Uuid, ApiProblem> {
    require_bom(tx, org, bom_id).await?;
    let keys = operations
        .iter()
        .map(|op| op.work_center_id.as_str())
        .collect::<HashSet<_>>()
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let centers = sqlx::query_scalar!(
        "SELECT id FROM manufacturing_work_centers WHERE org_id=$1 AND id=ANY($2::uuid[])",
        org,
        &keys
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if centers.len() != keys.len() {
        return Err(invalid("이 조직에 등록된 작업장을 선택하세요."));
    }
    sqlx::query_scalar!(
        "INSERT INTO manufacturing_routings(org_id,code,bom_id,operations)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
        org,
        code,
        bom_id,
        json!(operations)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 등록된 공정 라우팅 코드입니다."))
}

#[derive(Debug, Clone)]
pub struct NewWorkOrder {
    pub code: String,
    pub bom_id: Uuid,
    pub routing_id: Option<Uuid>,
    pub source_id: Uuid,
    pub target_id: Uuid,
    pub quantity: String,
    pub plan_id: Option<Uuid>,
}

pub async fn create_work_order(
    tx: &mut Tx,
    org_id: Uuid,
    input: NewWorkOrder,
) -> Result<Uuid, ApiProblem> {
    let distinct = input.source_id != input.target_id;
    create_order(tx, org_id, input, distinct).await
}

pub(super) async fn create_order(
    tx: &mut Tx,
    org_id: Uuid,
    input: NewWorkOrder,
    distinct: bool,
) -> Result<Uuid, ApiProblem> {
    require_bom(tx, org_id, input.bom_id).await?;
    let routing = if let Some(id) = input.routing_id {
        Some(
            sqlx::query!(
                "SELECT id,operations FROM manufacturing_routings WHERE id=$1 AND bom_id=$2 AND org_id=$3",
                id,
                input.bom_id,
                org_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| invalid("이 BOM에 등록된 공정 라우팅을 선택하세요."))?,
        )
    } else {
        None
    };
    // TS는 원문으로 중복을 제거한 뒤 DB에서 찾은 창고 수와 비교한다.
    if distinct && input.source_id == input.target_id {
        return Err(invalid("이 조직에 등록된 창고를 선택하세요."));
    }
    require_warehouses(tx, org_id, &[input.source_id, input.target_id]).await?;
    let id = sqlx::query_scalar!(
        "INSERT INTO manufacturing_orders(org_id,code,bom_id,source_id,target_id,quantity,plan_id)
         VALUES ($1,$2,$3,$4,$5,$6::text::numeric,$7) ON CONFLICT DO NOTHING RETURNING id",
        org_id,
        input.code,
        input.bom_id,
        input.source_id,
        input.target_id,
        input.quantity,
        input.plan_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 등록된 작업지시 코드입니다."))?;
    if let Some(route) = routing {
        sqlx::query!(
            "INSERT INTO manufacturing_job_cards(routing_id,order_id,ordinal,work_center_id,name)
             SELECT $1,$2,ordinal::int,(op->>'workCenterId')::uuid,op->>'name'
             FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS r(op,ordinal)",
            route.id,
            id,
            route.operations
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(id)
}

/// MES에 배포한 작업지시는 현장 기록으로만 진행하고 입고한다.
async fn require_unreleased(tx: &mut Tx, order: Uuid) -> Result<(), ApiProblem> {
    let released = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM mes_orders WHERE order_id=$1) AS "released!""#,
        order
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if released {
        return Err(conflict(
            "MES에 배포한 작업지시입니다. 작업 현장과 생산 현황에서 처리하세요.",
        ));
    }
    Ok(())
}

pub(super) async fn card(
    tx: &mut Tx,
    org: Uuid,
    card_id: Uuid,
    transition: &str,
) -> Result<Uuid, ApiProblem> {
    let card = sqlx::query!(
        "SELECT c.order_id,c.ordinal,c.started_at,c.completed_at FROM manufacturing_job_cards c
         JOIN manufacturing_orders o ON o.id=c.order_id WHERE c.id=$1 AND o.org_id=$2",
        card_id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 등록된 작업카드를 선택하세요."))?;
    require_unreleased(tx, card.order_id).await?;
    if transition == "START" {
        if card.started_at.is_some() {
            return Err(conflict("이미 시작한 작업카드입니다."));
        }
        let pending = sqlx::query_scalar!(
            "SELECT id FROM manufacturing_job_cards WHERE order_id=$1 AND ordinal<$2 AND completed_at IS NULL LIMIT 1",
            card.order_id,
            card.ordinal
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if pending.is_some() {
            return Err(conflict("선행 작업카드를 먼저 완료하세요."));
        }
        sqlx::query!(
            "UPDATE manufacturing_job_cards SET started_at=date_trunc('milliseconds',$2::timestamptz) WHERE id=$1",
            card_id,
            OffsetDateTime::now_utc()
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    } else {
        if card.started_at.is_none() || card.completed_at.is_some() {
            return Err(conflict("진행 중인 작업카드를 선택하세요."));
        }
        sqlx::query!(
            "UPDATE manufacturing_job_cards SET completed_at=date_trunc('milliseconds',$2::timestamptz) WHERE id=$1",
            card_id,
            OffsetDateTime::now_utc()
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(card_id)
}

pub(super) async fn production(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    order_id: Uuid,
    quantity: &str,
    expected: i64,
    lots: Option<&[LotAllocation]>,
) -> Result<Uuid, ApiProblem> {
    let order = sqlx::query!(
        r#"SELECT o.source_id,o.target_id,o.quantity::text AS "quantity!",o.completed::text AS "completed!",
                  o.row_version,b.product_id,b.materials AS "materials: Json<Vec<Material>>"
           FROM manufacturing_orders o JOIN manufacturing_boms b ON b.id=o.bom_id WHERE o.id=$1 AND o.org_id=$2"#,
        order_id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 등록된 작업지시를 선택하세요."))?;
    require_unreleased(tx, order_id).await?;
    version::check(order.row_version, expected)
        .map_err(|_| conflict("작업지시가 갱신되었습니다. 다시 조회하세요."))?;
    let pending = sqlx::query_scalar!(
        "SELECT id FROM manufacturing_job_cards WHERE order_id=$1 AND completed_at IS NULL LIMIT 1",
        order_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if pending.is_some() {
        return Err(conflict(
            "모든 작업카드를 완료한 뒤 생산 실적을 등록하세요.",
        ));
    }
    let completed = scaled(&order.completed)? + scaled(quantity)?;
    if completed > scaled(&order.quantity)? {
        return Err(conflict("생산 수량이 작업지시 잔량을 초과합니다."));
    }
    let mut lines = Vec::new();
    for material in order.materials.0 {
        lines.push(StockLine {
            item_id: parse_id(&material.item_id)?,
            warehouse_id: order.source_id,
            quantity: consumption(&material.quantity, quantity)?,
        });
    }
    lines.push(StockLine {
        item_id: order.product_id,
        warehouse_id: order.target_id,
        quantity: quantity.to_owned(),
    });
    let entry = post_entry(
        tx,
        actor,
        org,
        EntryDetails {
            kind: "PRODUCTION".into(),
            order_id: Some(order_id),
            ..Default::default()
        },
        &lines,
        None,
        lots,
        None,
        None,
    )
    .await?;
    sqlx::query!(
        "UPDATE manufacturing_orders SET completed=$2::text::numeric,row_version=$3 WHERE id=$1",
        order_id,
        decimal(completed),
        version::next(order.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(entry.id)
}

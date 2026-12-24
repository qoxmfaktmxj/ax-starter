//! 작업지시 배포와 배포 취소, 현장 기록 취소, 완제품 입고.
use ax_finance::inventory::lock_inventory;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    time::{business_date, iso_date, server_time},
    validate::parse_id,
};
use serde::Serialize;
use sqlx::PgPool;
use time::{Date, Duration};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    Event, MesMaster, MesScope, MesTime, conflict,
    dto::OrderAction,
    invalid, lock_order, masters, open, record,
    view::{self, MesItem, MesOperation, MesOrder},
};
use crate::manufacturing::{
    EntryDetails, LotAllocation, LotMetadata, StockLine, post_entry,
    quantity::{consumed, decimal, scaled},
};

pub(super) async fn execute(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    input: &OrderAction,
) -> Result<Uuid, ApiProblem> {
    // 재고 전기와 같은 잠금. 로트 번호와 작업지시 실적이 다른 전기와 겹치지 않게 작업지시보다 먼저 잡는다.
    lock_inventory(tx, org).await?;
    match input {
        OrderAction::Release { order_id, due_on } => {
            release(tx, actor, org, *order_id, due_on.as_deref()).await
        }
        OrderAction::Withdraw {
            order_id,
            row_version,
        } => {
            lock_order(tx, org, *order_id, *row_version).await?;
            withdraw(tx, *order_id).await
        }
        OrderAction::Void {
            event_id,
            row_version,
            note,
        } => void(tx, actor, org, *event_id, *row_version, note).await,
        OrderAction::Receive {
            order_id,
            row_version,
        } => {
            lock_order(tx, org, *order_id, *row_version).await?;
            receive(tx, actor, org, *order_id).await
        }
    }
}

#[derive(Debug, Serialize, ToSchema)]
struct MesCandidate {
    id: Uuid,
    code: String,
    item: MesItem,
    quantity: String,
    /// 배포할 수 없는 이유.
    #[schema(required)]
    problem: Option<String>,
}

/// 시작하지 않은 작업지시. `order`를 주면 그 하나만 본다.
async fn candidates(
    tx: &mut Tx,
    org: Uuid,
    order: Option<Uuid>,
) -> Result<Vec<MesCandidate>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT w.id,w.code,i.id AS item_id,i.code AS item_code,i.name AS item_name,i.unit,
                  trim_scale(w.quantity)::text AS "quantity!",
                  CASE WHEN c.id IS NULL THEN '공정 라우팅이 없는 작업지시입니다.'
                       WHEN s.routing_id IS NULL THEN '라우팅에 작업표준을 등록하세요.' END AS problem
           FROM manufacturing_orders w JOIN manufacturing_boms b ON b.id=w.bom_id
           JOIN manufacturing_items i ON i.id=b.product_id
           LEFT JOIN manufacturing_job_cards c ON c.order_id=w.id AND c.ordinal=1
           LEFT JOIN mes_work_standards s ON s.routing_id=c.routing_id
           WHERE w.org_id=$1 AND ($2::uuid IS NULL OR w.id=$2) AND w.completed=0
             AND NOT EXISTS(SELECT 1 FROM mes_orders m WHERE m.order_id=w.id)
             AND NOT EXISTS(SELECT 1 FROM manufacturing_job_cards k WHERE k.order_id=w.id AND k.started_at IS NOT NULL)
           ORDER BY w.code"#,
        org,
        order
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(rows
        .into_iter()
        .map(|r| MesCandidate {
            id: r.id,
            code: r.code,
            item: MesItem {
                id: r.item_id,
                code: r.item_code,
                name: r.item_name,
                unit: r.unit,
            },
            quantity: r.quantity,
            problem: r.problem,
        })
        .collect())
}

async fn release(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    order: Uuid,
    due_on: Option<&str>,
) -> Result<Uuid, ApiProblem> {
    let candidate = candidates(tx, org, Some(order))
        .await?
        .pop()
        .ok_or_else(|| conflict("시작하지 않은 작업지시만 배포할 수 있습니다."))?;
    if let Some(problem) = candidate.problem {
        return Err(conflict(&problem));
    }
    let now = server_time(tx).await?;
    let (lot_code, shelf_life_days) =
        lot_code(tx, candidate.item.id, candidate.code, business_date(now)).await?;
    sqlx::query!(
        "INSERT INTO mes_orders(order_id,item_id,lot_code,due_on,shelf_life_days,released_by,released_at)
         VALUES ($1,$2,$3,$4::text::date,$5,$6,$7)",
        order,
        candidate.item.id,
        lot_code,
        due_on,
        shelf_life_days,
        actor.actor_id,
        now
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 작업표준을 복사한다. 이후 표준을 고쳐도 배포한 작업은 바뀌지 않는다.
    sqlx::query!(
        "INSERT INTO mes_operations(job_card_id,order_id,process_id,setup_minutes,cycle_seconds,instruction,material_ids)
         SELECT c.id,c.order_id,(s.step->>'processId')::uuid,(s.step->>'setupMinutes')::int,
           (s.step->>'cycleSeconds')::numeric,s.step->>'instruction',
           ARRAY(SELECT jsonb_array_elements_text(s.step->'materialIds')::uuid)
         FROM manufacturing_job_cards c JOIN mes_work_standards w ON w.routing_id=c.routing_id
         CROSS JOIN LATERAL jsonb_array_elements(w.steps) WITH ORDINALITY AS s(step,ordinal)
         WHERE c.order_id=$1 AND s.ordinal=c.ordinal",
        order
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(order)
}

/// 품목 규칙의 다음 로트 번호와 유효일수. 규칙이 없으면 작업지시 코드를 쓴다.
async fn lot_code(
    tx: &mut Tx,
    item: Uuid,
    order_code: String,
    today: Date,
) -> Result<(String, Option<i32>), ApiProblem> {
    let rule = sqlx::query!(
        "SELECT prefix,period,digits,shelf_life_days FROM mes_lot_rules WHERE item_id=$1",
        item
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let Some(rule) = rule else {
        let used = sqlx::query_scalar!(
            r#"SELECT EXISTS(SELECT 1 FROM mes_orders WHERE item_id=$1 AND lot_code=$2)
                 OR EXISTS(SELECT 1 FROM inventory_lots WHERE item_id=$1 AND code=$2) AS "used!""#,
            item,
            order_code
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        return if used {
            Err(conflict(
                "작업지시 코드와 같은 로트 번호가 이미 있습니다. 품목의 로트 채번 규칙을 등록하세요.",
            ))
        } else {
            Ok((order_code, None))
        };
    };
    let stem = lot_stem(&rule.prefix, &rule.period, today);
    let next = sqlx::query_scalar!(
        r#"SELECT coalesce(max(substr(code,length($2)+1)::bigint),0)+1 AS "next!"
           FROM (SELECT lot_code AS code FROM mes_orders WHERE item_id=$1
                 UNION ALL SELECT code FROM inventory_lots WHERE item_id=$1) used
           WHERE starts_with(code,$2) AND substr(code,length($2)+1)~'^[0-9]{1,9}$'"#,
        item,
        stem
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let digits = usize::try_from(rule.digits).unwrap_or_default();
    Ok((format!("{stem}{next:0digits$}"), rule.shelf_life_days))
}

/// 접두어와 기간. 순번은 이 값이 같은 번호끼리 센다.
fn lot_stem(prefix: &str, period: &str, today: Date) -> String {
    let date = iso_date(today).replace('-', "");
    let date = &date[2..];
    let date = match period {
        "DAY" => date,
        "MONTH" => &date[..4],
        _ => &date[..2],
    };
    format!("{prefix}{date}-")
}

async fn withdraw(tx: &mut Tx, order: Uuid) -> Result<Uuid, ApiProblem> {
    let recorded = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM mes_events e JOIN mes_operations p ON p.job_card_id=e.operation_id
             WHERE p.order_id=$1) AS "recorded!""#,
        order
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if recorded {
        return Err(conflict(
            "현장 기록이 있는 작업지시는 배포를 취소할 수 없습니다.",
        ));
    }
    sqlx::query!("DELETE FROM mes_operations WHERE order_id=$1", order)
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    sqlx::query!("DELETE FROM mes_orders WHERE order_id=$1", order)
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    Ok(order)
}

async fn void(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    id: Uuid,
    row_version: i64,
    note: &str,
) -> Result<Uuid, ApiProblem> {
    let target = sqlx::query!(
        "SELECT p.order_id,e.operation_id,e.kind FROM mes_events e JOIN mes_operations p ON p.job_card_id=e.operation_id
         JOIN manufacturing_orders w ON w.id=p.order_id WHERE e.id=$1 AND w.org_id=$2",
        id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직의 현장 기록을 선택하세요."))?;
    if !matches!(target.kind.as_str(), "REPORT" | "FEED") {
        return Err(invalid("보고와 투입 기록만 취소할 수 있습니다."));
    }
    lock_order(tx, org, target.order_id, row_version).await?;
    let voided = sqlx::query_scalar!(
        r#"SELECT EXISTS(SELECT 1 FROM mes_events WHERE voids_id=$1) AS "voided!""#,
        id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if voided {
        return Err(conflict("이미 취소한 기록입니다."));
    }
    if target.kind == "REPORT" {
        let operations = view::operations(tx, &[target.order_id])
            .await?
            .remove(&target.order_id)
            .unwrap_or_default();
        let position = operations.iter().position(|o| o.id == target.operation_id);
        if operations
            .iter()
            .skip(position.map_or(0, |p| p + 1))
            .any(|o| o.state != "WAITING")
        {
            return Err(conflict(
                "다음 공정을 시작한 뒤에는 보고를 취소할 수 없습니다.",
            ));
        }
        // 완료한 공정은 정지로 되돌려 다시 보고하고 완료하게 한다.
        sqlx::query!(
            "WITH reopened AS (UPDATE mes_operations SET state='STOPPED' WHERE job_card_id=$1 AND state='DONE' RETURNING job_card_id)
             UPDATE manufacturing_job_cards SET completed_at=NULL WHERE id IN (SELECT job_card_id FROM reopened)",
            target.operation_id
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    let mut event = Event::new(target.operation_id, "VOID", server_time(tx).await?);
    event.voids_id = Some(id);
    event.note = note;
    record(tx, actor, &event).await?;
    Ok(id)
}

/// 자재를 투입한 로트와 처리 수량대로 출고하고 양품을 입고한 뒤 마감한다.
async fn receive(tx: &mut Tx, actor: &Actor, org: Uuid, id: Uuid) -> Result<Uuid, ApiProblem> {
    let operations = view::operations(tx, &[id])
        .await?
        .remove(&id)
        .unwrap_or_default();
    if !view::finished(&operations) {
        return Err(conflict("모든 공정을 완료한 뒤 입고하세요."));
    }
    let order = sqlx::query!(
        r#"SELECT w.source_id,w.target_id,m.item_id,m.lot_code,m.shelf_life_days,
                  EXISTS(SELECT 1 FROM inventory_lot_tracking t WHERE t.org_id=w.org_id AND t.item_id=m.item_id) AS "tracked!"
           FROM mes_orders m JOIN manufacturing_orders w ON w.id=m.order_id WHERE m.order_id=$1"#,
        id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (mut lines, mut lots) = materials(tx, id, &operations, order.source_id).await?;
    let last = operations.last().filter(|o| o.state == "DONE");
    let good = last.map_or("0", |o| o.good.as_str());
    if good != "0" {
        lines.push(StockLine {
            item_id: order.item_id,
            warehouse_id: order.target_id,
            quantity: good.to_owned(),
        });
        if order.tracked {
            let made = last
                .and_then(|o| o.completed_at)
                .map(|at| business_date(at.0))
                .ok_or_else(ApiProblem::internal)?;
            lots.push(LotAllocation {
                item_id: order.item_id.to_string(),
                warehouse_id: order.target_id.to_string(),
                direction: "IN".into(),
                quantity: good.to_owned(),
                lot_id: None,
                new_lot: Some(LotMetadata {
                    code: order.lot_code,
                    manufactured_on: iso_date(made),
                    expires_on: order
                        .shelf_life_days
                        .and_then(|days| made.checked_add(Duration::days(days.into())))
                        .map(iso_date),
                }),
            });
        }
    }
    // 먼저 마감해야 예약한 로트 번호로 완제품 로트를 만들 수 있다.
    sqlx::query!(
        "UPDATE mes_orders SET closed_at=$2,row_version=row_version+1 WHERE order_id=$1",
        id,
        server_time(tx).await?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if !lines.is_empty() {
        let kind = if good == "0" { "ISSUE" } else { "PRODUCTION" };
        let entry = post_entry(
            tx,
            actor,
            org,
            EntryDetails {
                kind: kind.into(),
                order_id: Some(id),
                ..Default::default()
            },
            &lines,
            None,
            Some(&lots),
            None,
            None,
        )
        .await?;
        sqlx::query!(
            "UPDATE mes_orders SET entry_id=$2 WHERE order_id=$1",
            id,
            entry.id
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    sqlx::query!(
        "UPDATE manufacturing_orders SET completed=$2::text::numeric,row_version=row_version+1 WHERE id=$1",
        id,
        good
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(id)
}

/// 로트 추적 자재는 투입한 로트별 합계, 나머지는 BOM 수량에 그 공정의 처리 수량을 곱한 값을 출고한다.
async fn materials(
    tx: &mut Tx,
    order: Uuid,
    operations: &[MesOperation],
    warehouse: Uuid,
) -> Result<(Vec<StockLine>, Vec<LotAllocation>), ApiProblem> {
    let mut lines = Vec::new();
    for operation in operations {
        let processed = scaled(&operation.good)? + scaled(&operation.scrap)?;
        for material in &operation.materials {
            if material.tracked {
                if processed > 0 && material.fed == "0" {
                    return Err(conflict(&format!(
                        "{} 투입을 기록한 뒤 입고하세요.",
                        material.name
                    )));
                }
                continue;
            }
            let used = consumed(&material.quantity, processed)?;
            if used > 0 {
                lines.push(StockLine {
                    item_id: material.item_id,
                    warehouse_id: warehouse,
                    quantity: decimal(-used),
                });
            }
        }
    }
    let fed = sqlx::query!(
        r#"SELECT e.item_id AS "item_id!",e.lot_id AS "lot_id!",trim_scale(sum(e.quantity))::text AS "quantity!"
           FROM mes_live_events e JOIN mes_operations p ON p.job_card_id=e.operation_id
           WHERE p.order_id=$1 AND e.kind='FEED' GROUP BY e.item_id,e.lot_id"#,
        order
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut lots = Vec::new();
    for feed in fed {
        lines.push(StockLine {
            item_id: feed.item_id,
            warehouse_id: warehouse,
            quantity: format!("-{}", feed.quantity),
        });
        lots.push(LotAllocation {
            item_id: feed.item_id.to_string(),
            warehouse_id: warehouse.to_string(),
            direction: "OUT".into(),
            quantity: feed.quantity,
            lot_id: Some(feed.lot_id.to_string()),
            new_lot: None,
        });
    }
    Ok((lines, lots))
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesOrders {
    #[serde(flatten)]
    scope: MesScope,
    work_centers: Vec<MesMaster>,
    equipment: Vec<MesMaster>,
    candidates: Vec<MesCandidate>,
    orders: Vec<MesOrder>,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selected: Option<&str>,
) -> Result<MesOrders, ApiProblem> {
    let (mut tx, scope) = open(pool, session, Permission::ManufacturingManage, selected).await?;
    let work_centers = masters::work_centers(&mut tx, scope.org_id).await?;
    let equipment = sqlx::query_as!(
        MesMaster,
        "SELECT id,code,name FROM maintenance_equipment WHERE org_id=$1 ORDER BY code",
        scope.org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (candidates, orders) = match scope.org_id {
        Some(org) => (
            candidates(&mut tx, org, None).await?,
            view::orders(&mut tx, org, true).await?,
        ),
        None => (Vec::new(), Vec::new()),
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(MesOrders {
        scope,
        work_centers,
        equipment,
        candidates,
        orders,
    })
}

#[derive(Debug, Serialize, ToSchema)]
struct MesVoid {
    at: MesTime,
    note: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesEvent {
    id: Uuid,
    operation_id: Uuid,
    #[schema(pattern = "^(START|FEED|REPORT|STOP|RESUME|COMPLETE)$")]
    kind: String,
    at: MesTime,
    #[schema(required)]
    equipment: Option<String>,
    /// 사번을 적지 않았으면 로그인한 계정의 사원. 연결된 사원이 없으면 비운다.
    #[schema(required)]
    worker: Option<String>,
    #[schema(required)]
    reason: Option<String>,
    good: String,
    scrap: String,
    #[schema(required)]
    lot: Option<String>,
    quantity: String,
    note: String,
    #[schema(required)]
    voided: Option<MesVoid>,
}

/// 작업지시 하나의 현장 기록. 최근 기록이 먼저다.
pub(super) async fn events(
    pool: &PgPool,
    session: &Actor,
    order: &str,
) -> Result<Vec<MesEvent>, ApiProblem> {
    let (mut tx, scope) = open(pool, session, Permission::ManufacturingManage, None).await?;
    let missing = || ApiProblem::not_found("배포한 작업지시를 찾을 수 없습니다.");
    let id = parse_id(order).map_err(|_| missing())?;
    let orgs: Vec<Uuid> = scope.organizations.iter().map(|o| o.id).collect();
    sqlx::query_scalar!(
        "SELECT m.order_id FROM mes_orders m JOIN manufacturing_orders w ON w.id=m.order_id
         WHERE m.order_id=$1 AND w.org_id=ANY($2)",
        id,
        &orgs
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let rows = sqlx::query!(
        r#"SELECT e.id,e.operation_id,e.kind,e.at AS "at: MesTime",q.name AS "equipment?",
                  COALESCE(u.name,s.name) AS "worker?",
                  r.name AS "reason?",trim_scale(e.good)::text AS "good!",trim_scale(e.scrap)::text AS "scrap!",
                  l.code AS "lot?",trim_scale(e.quantity)::text AS "quantity!",e.note,
                  v.at AS "voided_at?: MesTime",v.note AS "voided_note?"
           FROM mes_events e JOIN mes_operations p ON p.job_card_id=e.operation_id
           LEFT JOIN maintenance_equipment q ON q.id=e.equipment_id LEFT JOIN employees u ON u.id=e.worker_id
           JOIN app_users a ON a.id=e.actor_id LEFT JOIN employees s ON s.id=a.employee_id
           LEFT JOIN mes_reasons r ON r.id=e.reason_id LEFT JOIN inventory_lots l ON l.id=e.lot_id
           LEFT JOIN mes_events v ON v.voids_id=e.id
           WHERE p.order_id=$1 AND e.kind<>'VOID' ORDER BY e.at DESC,e.sequence DESC"#,
        id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(rows
        .into_iter()
        .map(|r| MesEvent {
            id: r.id,
            operation_id: r.operation_id,
            kind: r.kind,
            at: r.at,
            equipment: r.equipment,
            worker: r.worker,
            reason: r.reason,
            good: r.good,
            scrap: r.scrap,
            lot: r.lot,
            quantity: r.quantity,
            note: r.note,
            voided: r
                .voided_at
                .zip(r.voided_note)
                .map(|(at, note)| MesVoid { at, note }),
        })
        .collect())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::lot_stem;
    use time::{Date, Month};

    #[test]
    fn a_lot_number_counts_within_its_period() {
        let today = Date::from_calendar_date(2026, Month::December, 4).unwrap();
        assert_eq!(lot_stem("FG-", "DAY", today), "FG-261204-");
        assert_eq!(lot_stem("FG-", "MONTH", today), "FG-2612-");
        assert_eq!(lot_stem("FG", "YEAR", today), "FG26-");
    }
}

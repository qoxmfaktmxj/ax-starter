//! 작업 현장 단말: 시작, 자재 로트 투입, 양품/불량 보고, 정지와 재개, 완료.
use ax_finance::inventory::lock_inventory;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    lock,
    time::{business_date, iso_date, server_time},
};
use serde::Serialize;
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    Event, MesMaster, MesScope, conflict,
    dto::{Work, WorkAction},
    invalid, lock_order, masters, open, record,
    view::{self, MesOperation, MesOrderHead},
};
use crate::manufacturing::quantity::{decimal, scaled};

pub(super) async fn execute(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    input: &Work,
) -> Result<Uuid, ApiProblem> {
    // 로트 잔량을 보는 투입은 재고 전기와 같은 잠금을 쓴다. 배포, 입고처럼 작업지시보다 먼저 잡는다.
    if matches!(input.action, WorkAction::Feed { .. }) {
        lock_inventory(tx, org).await?;
    }
    let order = sqlx::query!(
        "SELECT w.id,w.source_id FROM mes_operations p JOIN manufacturing_orders w ON w.id=p.order_id
         WHERE p.job_card_id=$1 AND w.org_id=$2",
        input.operation_id,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 배포한 작업을 선택하세요."))?;
    lock_order(tx, org, order.id, input.row_version).await?;
    let operations = view::operations(tx, &[order.id])
        .await?
        .remove(&order.id)
        .unwrap_or_default();
    let operation = operations
        .iter()
        .find(|o| o.id == input.operation_id)
        .ok_or_else(ApiProblem::internal)?;
    let now = server_time(tx).await?;
    let mut event = Event::new(operation.id, "START", now);
    event.worker_id = match &input.worker {
        Some(number) => Some(worker(tx, org, number).await?),
        None => None,
    };
    event.equipment_id = operation.equipment_id;
    match &input.action {
        WorkAction::Start { equipment_id } => {
            if operation.state != "WAITING" {
                return Err(conflict("이미 시작한 작업입니다."));
            }
            if !operation.ready {
                return Err(conflict("앞 공정을 완료한 뒤 시작하세요."));
            }
            event.equipment_id = claim(tx, operation.work_center_id, *equipment_id).await?;
            move_to(tx, &event, "RUNNING").await?;
            record(tx, actor, &event).await?;
        }
        WorkAction::Resume { equipment_id } => {
            if operation.state != "STOPPED" {
                return Err(conflict("정지한 작업만 재개할 수 있습니다."));
            }
            event.kind = "RESUME";
            event.equipment_id = claim(tx, operation.work_center_id, *equipment_id).await?;
            move_to(tx, &event, "RUNNING").await?;
            record(tx, actor, &event).await?;
        }
        WorkAction::Feed {
            item_id,
            lot_code,
            quantity,
        } => {
            if operation.state == "WAITING" {
                return Err(conflict("작업을 시작한 뒤 자재를 투입하세요."));
            }
            if !operation
                .materials
                .iter()
                .any(|m| m.tracked && m.item_id == *item_id)
            {
                return Err(invalid("이 공정에 투입하는 로트 추적 자재를 선택하세요."));
            }
            event.kind = "FEED";
            event.item_id = Some(*item_id);
            event.lot_id =
                Some(usable_lot(tx, *item_id, lot_code, quantity, order.source_id, now).await?);
            event.quantity = quantity;
            record(tx, actor, &event).await?;
        }
        WorkAction::Report {
            good,
            scrap,
            reason_id,
        } => {
            working(operation)?;
            let (made, lost) = (scaled(good)?, scaled(scrap)?);
            if made + lost == 0 {
                return Err(invalid("양품이나 불량 수량을 입력하세요."));
            }
            if (lost > 0) != reason_id.is_some() {
                return Err(invalid("불량 수량이 있을 때 불량 사유를 선택하세요."));
            }
            if made + lost > remaining(operation)? {
                return Err(conflict("남은 투입 수량을 넘겨 보고할 수 없습니다."));
            }
            if let Some(id) = reason_id {
                reason(tx, org, *id, "DEFECT").await?;
            }
            event.kind = "REPORT";
            event.good = good;
            event.scrap = scrap;
            event.reason_id = *reason_id;
            record(tx, actor, &event).await?;
        }
        WorkAction::Stop {
            reason_id,
            note,
            minutes_ago,
        } => {
            if operation.state != "RUNNING" {
                return Err(conflict("가동 중인 작업만 정지할 수 있습니다."));
            }
            let (name, loss) = reason(tx, org, *reason_id, "STOP").await?;
            event.kind = "STOP";
            event.at = now - Duration::minutes(minutes_ago.unwrap_or(0).into());
            if operation.since.is_some_and(|since| event.at < since.0) {
                return Err(invalid(
                    "정지 시각은 마지막 시작이나 재개보다 앞설 수 없습니다.",
                ));
            }
            event.reason_id = Some(*reason_id);
            event.note = note;
            move_to(tx, &event, "STOPPED").await?;
            let sequence = record(tx, actor, &event).await?;
            if let (Some("BREAKDOWN"), Some(equipment)) = (loss.as_deref(), event.equipment_id) {
                report_breakdown(tx, actor, org, equipment, sequence, &name, note).await?;
            }
        }
        WorkAction::Complete => {
            working(operation)?;
            let processed = scaled(&operation.good)? + scaled(&operation.scrap)?;
            if operation.ordinal > 1 && remaining(operation)? > 0 {
                return Err(conflict(
                    "앞 공정에서 받은 수량을 모두 양품이나 불량으로 보고하세요.",
                ));
            }
            if processed > 0
                && operation
                    .materials
                    .iter()
                    .any(|m| m.tracked && m.fed == "0")
            {
                return Err(conflict("로트 추적 자재를 투입한 뒤 완료하세요."));
            }
            event.kind = "COMPLETE";
            move_to(tx, &event, "DONE").await?;
            record(tx, actor, &event).await?;
        }
    }
    Ok(operation.id)
}

fn working(operation: &MesOperation) -> Result<(), ApiProblem> {
    if matches!(operation.state.as_str(), "RUNNING" | "STOPPED") {
        Ok(())
    } else {
        Err(conflict("진행 중인 작업을 선택하세요."))
    }
}

fn remaining(operation: &MesOperation) -> Result<i128, ApiProblem> {
    let input = scaled(operation.input.as_deref().unwrap_or("0"))?;
    Ok(input - scaled(&operation.good)? - scaled(&operation.scrap)?)
}

/// 작업 상태와 작업카드 시각을 함께 바꾼다. 다시 연 작업을 재개해도 처음 시작한 시각은 그대로다.
async fn move_to(tx: &mut Tx, event: &Event<'_>, state: &str) -> Result<(), ApiProblem> {
    sqlx::query!(
        "UPDATE mes_operations SET state=$2,equipment_id=$3 WHERE job_card_id=$1",
        event.operation_id,
        state,
        event.equipment_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE manufacturing_job_cards SET started_at=coalesce(started_at,$2),
           completed_at=CASE WHEN $3='DONE' THEN $2 END WHERE id=$1",
        event.operation_id,
        event.at,
        state
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

/// 작업장에 연결한 설비가 있으면 하나를 골라야 한다. 설비 행을 잠가 한 설비에서 한 작업만 가동한다.
async fn claim(
    tx: &mut Tx,
    work_center: Uuid,
    chosen: Option<Uuid>,
) -> Result<Option<Uuid>, ApiProblem> {
    let Some(id) = chosen else {
        let linked = sqlx::query_scalar!(
            r#"SELECT EXISTS(SELECT 1 FROM mes_equipment WHERE work_center_id=$1) AS "linked!""#,
            work_center
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        return if linked {
            Err(invalid("이 작업장의 설비를 선택하세요."))
        } else {
            Ok(None)
        };
    };
    sqlx::query_scalar!(
        "SELECT equipment_id FROM mes_equipment WHERE equipment_id=$1 AND work_center_id=$2 FOR UPDATE",
        id,
        work_center
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 작업장에 연결한 설비를 선택하세요."))?;
    if masters::running(tx, id).await? {
        return Err(conflict("이미 다른 작업을 가동 중인 설비입니다."));
    }
    Ok(Some(id))
}

async fn worker(tx: &mut Tx, org: Uuid, number: &str) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM employees WHERE employee_no=$1 AND org_id=$2 AND status='ACTIVE' AND deleted_at IS NULL",
        number,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 재직 중인 사원의 사번을 입력하세요."))
}

/// 사용 중인 사유의 이름과 손실 구분.
async fn reason(
    tx: &mut Tx,
    org: Uuid,
    id: Uuid,
    kind: &str,
) -> Result<(String, Option<String>), ApiProblem> {
    sqlx::query!(
        "SELECT name,loss FROM mes_reasons WHERE id=$1 AND org_id=$2 AND kind=$3 AND active",
        id,
        org,
        kind
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .map(|r| (r.name, r.loss))
    .ok_or_else(|| {
        invalid(if kind == "STOP" {
            "사용 중인 정지 사유를 선택하세요."
        } else {
            "사용 중인 불량 사유를 선택하세요."
        })
    })
}

/// 유효기한과 출고 창고의 남은 수량을 확인한 로트. 다른 작업에 투입했지만 아직 전기하지 않은 수량은 뺀다.
async fn usable_lot(
    tx: &mut Tx,
    item: Uuid,
    code: &str,
    quantity: &str,
    warehouse: Uuid,
    now: OffsetDateTime,
) -> Result<Uuid, ApiProblem> {
    let lot = sqlx::query!(
        r#"SELECT l.id,l.expires_on::text AS expires_on,trim_scale(
             coalesce((SELECT sum(o.quantity) FROM inventory_lot_openings o WHERE o.lot_id=l.id AND o.warehouse_id=$3),0)
             +coalesce((SELECT sum(m.quantity) FROM inventory_lot_movements m JOIN stock_movements s ON s.id=m.movement_id
                WHERE m.lot_id=l.id AND s.warehouse_id=$3),0)
             -coalesce((SELECT sum(e.quantity) FROM mes_live_events e JOIN mes_operations p ON p.job_card_id=e.operation_id
                JOIN mes_orders r ON r.order_id=p.order_id JOIN manufacturing_orders w ON w.id=r.order_id
                WHERE e.lot_id=l.id AND w.source_id=$3 AND r.closed_at IS NULL),0))::text AS "left!"
           FROM inventory_lots l WHERE l.item_id=$1 AND l.code=$2"#,
        item,
        code,
        warehouse
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 자재로 등록된 로트번호가 아닙니다."))?;
    if lot
        .expires_on
        .is_some_and(|date| date < iso_date(business_date(now)))
    {
        return Err(invalid("유효기한이 지난 로트는 투입할 수 없습니다."));
    }
    let left = scaled(&lot.left)?;
    if scaled(quantity)? > left {
        return Err(conflict(&format!(
            "출고 창고에서 투입할 수 있는 로트 수량은 {}입니다.",
            decimal(left.max(0))
        )));
    }
    Ok(lot.id)
}

/// 고장으로 정지한 설비를 설비보전에 접수한다.
async fn report_breakdown(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    equipment: Uuid,
    sequence: i64,
    reason: &str,
    note: &str,
) -> Result<(), ApiProblem> {
    lock::xact_text(tx, &format!("maintenance:{org}")).await?;
    sqlx::query!(
        "WITH ticket AS (
           INSERT INTO maintenance_tickets(org_id,code,equipment_id,source,requester,title,description)
           VALUES ($1,$2,$3,'INTERNAL','작업 현장',$4,$5) RETURNING id
         ) INSERT INTO maintenance_logs(ticket_id,actor_id,event) SELECT id,$6,'request' FROM ticket",
        org,
        format!("MES-{sequence}"),
        equipment,
        reason,
        note,
        actor.actor_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MesStation {
    id: Uuid,
    code: String,
    name: String,
    /// 이 설비에서 지금 가동 중인 작업.
    #[schema(required)]
    operation_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
struct MesTerminalReason {
    id: Uuid,
    code: String,
    name: String,
    #[schema(pattern = "^(DEFECT|STOP)$")]
    kind: String,
}

#[derive(Debug, Serialize, ToSchema)]
struct MesTask {
    #[serde(flatten)]
    operation: MesOperation,
    order: MesOrderHead,
    /// 작업지시의 전체 공정 수.
    count: usize,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesTerminal {
    #[serde(flatten)]
    scope: MesScope,
    #[schema(required)]
    work_center_id: Option<Uuid>,
    work_centers: Vec<MesMaster>,
    equipment: Vec<MesStation>,
    reasons: Vec<MesTerminalReason>,
    operations: Vec<MesTask>,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selected: Option<&str>,
    center: Option<Uuid>,
) -> Result<MesTerminal, ApiProblem> {
    let (mut tx, scope) = open(pool, session, Permission::MesExecute, selected).await?;
    let work_centers = masters::work_centers(&mut tx, scope.org_id).await?;
    let work_center_id = match center {
        Some(id) if work_centers.iter().any(|c| c.id == id) => Some(id),
        Some(_) => return Err(invalid("이 조직에 등록된 작업장을 선택하세요.")),
        None => work_centers.first().map(|c| c.id),
    };
    let equipment = sqlx::query_as!(
        MesStation,
        r#"SELECT e.id,e.code,e.name,p.job_card_id AS "operation_id?" FROM mes_equipment l
           JOIN maintenance_equipment e ON e.id=l.equipment_id
           LEFT JOIN mes_operations p ON p.equipment_id=e.id AND p.state='RUNNING'
           WHERE l.work_center_id=$1 ORDER BY e.code"#,
        work_center_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let reasons = sqlx::query_as!(
        MesTerminalReason,
        "SELECT id,code,name,kind FROM mes_reasons WHERE org_id=$1 AND active ORDER BY kind,code",
        scope.org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let orders = match scope.org_id {
        Some(org) => view::orders(&mut tx, org, false).await?,
        None => Vec::new(),
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    let operations = orders
        .into_iter()
        .flat_map(|order| {
            let (head, count) = (order.head, order.operations.len());
            order.operations.into_iter().map(move |operation| MesTask {
                operation,
                order: head.clone(),
                count,
            })
        })
        .filter(|task| Some(task.operation.work_center_id) == work_center_id)
        .collect();
    Ok(MesTerminal {
        scope,
        work_center_id,
        work_centers,
        equipment,
        reasons,
        operations,
    })
}

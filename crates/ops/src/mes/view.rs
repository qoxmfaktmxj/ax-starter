//! 배포한 작업지시의 수량과 상태. 화면 조회와 현장 명령이 같은 계산을 쓴다.
use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use serde::Serialize;
use std::collections::HashMap;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{MesTime, dto::Times};

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(super) struct MesItem {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub unit: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesMaterial {
    pub item_id: Uuid,
    pub code: String,
    pub name: String,
    pub unit: String,
    /// 완제품 한 단위에 드는 양.
    pub quantity: String,
    /// 로트 추적 자재는 투입한 로트로, 나머지는 처리 수량으로 차감한다.
    pub tracked: bool,
    pub fed: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesOperation {
    pub id: Uuid,
    pub ordinal: i32,
    pub name: String,
    pub work_center_id: Uuid,
    #[schema(pattern = "^(WAITING|RUNNING|STOPPED|DONE)$")]
    pub state: String,
    /// 앞 공정이 끝났고 투입할 양품이 있다.
    pub ready: bool,
    #[schema(required)]
    pub equipment_id: Option<Uuid>,
    /// 앞 공정이 끝나기 전에는 알 수 없다.
    #[schema(required)]
    pub input: Option<String>,
    pub good: String,
    pub scrap: String,
    /// 현재 상태가 시작된 시각.
    #[schema(required)]
    pub since: Option<MesTime>,
    /// 정지 사유.
    #[schema(required)]
    pub reason: Option<String>,
    #[schema(required)]
    pub started_at: Option<MesTime>,
    #[schema(required)]
    pub completed_at: Option<MesTime>,
    #[serde(flatten)]
    pub times: Times,
    pub materials: Vec<MesMaterial>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MesOrderHead {
    pub id: Uuid,
    pub code: String,
    pub item: MesItem,
    pub quantity: String,
    pub lot_code: String,
    #[schema(required, format = Date)]
    pub due_on: Option<String>,
    /// READY는 더 진행할 공정이 없어 입고를 기다린다는 뜻이다.
    #[schema(pattern = "^(WAITING|RUNNING|READY|CLOSED)$")]
    pub state: &'static str,
    pub row_version: i32,
    pub released_at: MesTime,
    #[schema(required)]
    pub closed_at: Option<MesTime>,
}

#[derive(Debug, Serialize, ToSchema)]
pub(super) struct MesOrder {
    #[serde(flatten)]
    pub head: MesOrderHead,
    pub operations: Vec<MesOperation>,
}

/// 마지막 공정을 끝냈거나, 어느 공정이 양품 없이 끝나 더 진행할 수 없다.
pub(super) fn finished(operations: &[MesOperation]) -> bool {
    let done = |operation: &MesOperation| operation.state == "DONE";
    operations.last().is_some_and(done) || operations.iter().any(|o| done(o) && o.good == "0")
}

/// 작업지시별 공정. 공정 순서로 돌려준다.
pub(super) async fn operations(
    tx: &mut Tx,
    orders: &[Uuid],
) -> Result<HashMap<Uuid, Vec<MesOperation>>, ApiProblem> {
    let mut materials: HashMap<Uuid, Vec<MesMaterial>> = HashMap::new();
    for m in sqlx::query_file!("src/mes/sql/materials.sql", orders)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
    {
        materials
            .entry(m.operation_id)
            .or_default()
            .push(MesMaterial {
                item_id: m.item_id,
                code: m.code,
                name: m.name,
                unit: m.unit,
                quantity: m.quantity,
                tracked: m.tracked,
                fed: m.fed,
            });
    }
    let mut grouped: HashMap<Uuid, Vec<MesOperation>> = HashMap::new();
    for o in sqlx::query_file!("src/mes/sql/operations.sql", orders)
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
    {
        grouped.entry(o.order_id).or_default().push(MesOperation {
            id: o.id,
            ordinal: o.ordinal,
            name: o.name,
            work_center_id: o.work_center_id,
            ready: o.state == "WAITING" && o.input.as_deref().is_some_and(|input| input != "0"),
            state: o.state,
            equipment_id: o.equipment_id,
            input: o.input,
            good: o.good,
            scrap: o.scrap,
            since: o.since,
            reason: o.reason,
            started_at: o.started_at,
            completed_at: o.completed_at,
            times: Times {
                setup_minutes: o.setup_minutes,
                cycle_seconds: o.cycle_seconds,
                instruction: o.instruction,
            },
            materials: materials.remove(&o.id).unwrap_or_default(),
        });
    }
    Ok(grouped)
}

/// 진행 중인 작업지시 전부. `closed`면 최근 마감 50건도 뒤에 붙인다.
pub(super) async fn orders(
    tx: &mut Tx,
    org: Uuid,
    closed: bool,
) -> Result<Vec<MesOrder>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT m.order_id,w.code,m.item_id,i.code AS item_code,i.name AS item_name,i.unit,
                  trim_scale(w.quantity)::text AS "quantity!",m.lot_code,m.due_on::text AS due_on,m.row_version,
                  m.released_at AS "released_at: MesTime",m.closed_at AS "closed_at: MesTime"
           FROM mes_orders m JOIN manufacturing_orders w ON w.id=m.order_id JOIN manufacturing_items i ON i.id=m.item_id
           WHERE w.org_id=$1 AND (m.closed_at IS NULL OR ($2 AND m.order_id IN (
             SELECT c.order_id FROM mes_orders c JOIN manufacturing_orders o ON o.id=c.order_id
             WHERE o.org_id=$1 AND c.closed_at IS NOT NULL ORDER BY c.closed_at DESC LIMIT 50)))
           ORDER BY m.closed_at DESC NULLS FIRST,m.due_on NULLS LAST,m.released_at,w.code"#,
        org,
        closed
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.order_id).collect();
    let mut operations = operations(tx, &ids).await?;
    Ok(rows
        .into_iter()
        .map(|r| {
            let operations = operations.remove(&r.order_id).unwrap_or_default();
            let state = if r.closed_at.is_some() {
                "CLOSED"
            } else if finished(&operations) {
                "READY"
            } else if operations.iter().all(|o| o.state == "WAITING") {
                "WAITING"
            } else {
                "RUNNING"
            };
            MesOrder {
                head: MesOrderHead {
                    id: r.order_id,
                    code: r.code,
                    item: MesItem {
                        id: r.item_id,
                        code: r.item_code,
                        name: r.item_name,
                        unit: r.unit,
                    },
                    quantity: r.quantity,
                    lot_code: r.lot_code,
                    due_on: r.due_on,
                    state,
                    row_version: r.row_version,
                    released_at: r.released_at,
                    closed_at: r.closed_at,
                },
                operations,
            }
        })
        .collect())
}

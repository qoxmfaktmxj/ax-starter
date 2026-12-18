//! 부적합 격리와 처리(`packages/server/manufacturing/nonconformance.ts`).
use ax_auth::policy::permissions_for_role;
use ax_finance::{inventory::lock_inventory, valuation::valuation_settings};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{self, Tx, db_error},
    validate::parse_id,
    write,
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    EntryDetails, InspectionReading, LotAllocation, LotMetadata, QualityCheck, StockEntryRef,
    StockLine, evaluate_checks, manufacturing_scope,
    nc_dto::{DispositionTarget, NcAction, NonconformanceCommand, ReworkComponent},
    post_entry,
    quantity::{decimal, scaled},
    require_warehouses, timestamp,
};

fn invalid(message: &str) -> ApiProblem {
    ApiProblem::new(StatusCode::BAD_REQUEST, "INVALID_NONCONFORMANCE", message)
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "NONCONFORMANCE_CONFLICT")
}
fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("이 조직의 부적합을 처리할 수 없습니다.")
}
fn stale() -> ApiProblem {
    conflict("부적합이 갱신되었습니다. 다시 조회하세요.")
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct FailedInspectionLot {
    lot_id: Uuid,
    quantity: String,
    remaining: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct FailedInspection {
    id: Uuid,
    entry_id: Uuid,
    order_id: Option<Uuid>,
    item_id: Uuid,
    quantity: String,
    created_at: String,
    remaining: String,
    lots: Vec<FailedInspectionLot>,
}

/// 부적합 판정된 생산 검사와 출력 LOT별 생산 수량, 아직 격리하지 않은 수량.
async fn failed_inspections(
    tx: &mut Tx,
    org: Uuid,
    inspection: Option<Uuid>,
) -> Result<Vec<FailedInspection>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT i.id,e.id AS entry_id,e.order_id,s.id AS movement_id,s.item_id,s.quantity::text AS "quantity!",i.created_at
           FROM manufacturing_inspections i
           JOIN stock_entries e ON e.id=i.entry_id
           JOIN stock_movements s ON s.entry_id=e.id AND s.quantity>0
           WHERE e.org_id=$1 AND e.kind='PRODUCTION' AND i.passed=false AND ($2::uuid IS NULL OR i.id=$2)
           ORDER BY i.created_at DESC,i.id DESC"#,
        org,
        inspection
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let movements: Vec<Uuid> = rows.iter().map(|r| r.movement_id).collect();
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let produced = sqlx::query!(
        r#"SELECT movement_id,lot_id,quantity::text AS "quantity!" FROM inventory_lot_movements
           WHERE movement_id=ANY($1) ORDER BY lot_id"#,
        &movements
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let recorded = sqlx::query!(
        r#"SELECT inspection_id,lot_id,sum(quantity)::text AS "quantity!" FROM manufacturing_nonconformances
           WHERE inspection_id=ANY($1) GROUP BY inspection_id,lot_id"#,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let used = |id: Uuid, lot: Option<Uuid>| -> Result<i128, ApiProblem> {
        let mut sum = 0i128;
        for row in &recorded {
            if row.inspection_id == id && (lot.is_none() || row.lot_id == lot) {
                sum += scaled(&row.quantity)?;
            }
        }
        Ok(sum)
    };
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let mut lots = Vec::new();
        for lot in produced.iter().filter(|l| l.movement_id == row.movement_id) {
            lots.push(FailedInspectionLot {
                lot_id: lot.lot_id,
                quantity: lot.quantity.clone(),
                remaining: decimal(scaled(&lot.quantity)? - used(row.id, Some(lot.lot_id))?),
            });
        }
        out.push(FailedInspection {
            remaining: decimal(scaled(&row.quantity)? - used(row.id, None)?),
            created_at: timestamp(row.created_at)?,
            id: row.id,
            entry_id: row.entry_id,
            order_id: row.order_id,
            item_id: row.item_id,
            quantity: row.quantity,
            lots,
        });
    }
    Ok(out)
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcOrganization {
    id: Uuid,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcItem {
    id: Uuid,
    code: String,
    name: String,
    unit: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcWarehouse {
    id: Uuid,
    code: String,
    name: String,
    quarantine: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcLot {
    id: Uuid,
    item_id: Uuid,
    code: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcStandard {
    id: Uuid,
    code: String,
    item_id: Uuid,
    checks: Vec<QualityCheck>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcAccount {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcDisposition {
    id: Uuid,
    #[schema(pattern = "^(REWORK|SCRAP|RELEASE)$")]
    kind: String,
    code: Option<String>,
    quantity: String,
    reason: String,
    #[schema(pattern = "^(REWORKED|PASSED|FAILED|DONE)$")]
    status: String,
    row_version: i32,
    entry_id: Uuid,
    release_entry_id: Option<Uuid>,
    output_lot_id: Option<Uuid>,
    inspection_id: Option<Uuid>,
    loss_account_id: Option<Uuid>,
    amount: Option<String>,
    #[schema(value_type = Vec<ReworkComponent>)]
    components: Value,
    created_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NcRecord {
    id: Uuid,
    code: String,
    inspection_id: Uuid,
    parent_disposition_id: Option<Uuid>,
    item_id: Uuid,
    lot_id: Option<Uuid>,
    warehouse_id: Uuid,
    quarantine_warehouse_id: Uuid,
    quantity: String,
    open: String,
    #[schema(pattern = "^(OPEN|IN_REWORK|CLOSED)$")]
    status: String,
    reason: String,
    row_version: i32,
    created_at: String,
    dispositions: Vec<NcDisposition>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NonconformanceWorkspace {
    org_id: Option<Uuid>,
    organizations: Vec<NcOrganization>,
    valuation_active: bool,
    items: Vec<NcItem>,
    warehouses: Vec<NcWarehouse>,
    lots: Vec<NcLot>,
    standards: Vec<NcStandard>,
    loss_accounts: Vec<NcAccount>,
    failed_inspections: Vec<FailedInspection>,
    nonconformances: Vec<NcRecord>,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selected: Option<String>,
) -> Result<NonconformanceWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let access = manufacturing_scope(session, &actor)?;
    let organizations = sqlx::query_as!(
        NcOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY name",
        access.all,
        access.id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    // TS는 원문 조직 ID를 문자열로 비교한다.
    if let Some(raw) = &selected
        && !organizations.iter().any(|o| o.id.to_string() == *raw)
    {
        return Err(forbidden());
    }
    let org = match &selected {
        Some(raw) => Some(parse_id(raw)?),
        None => organizations
            .iter()
            .find(|o| Some(o.id) == access.id)
            .or(organizations.first())
            .map(|o| o.id),
    };
    let mut workspace = NonconformanceWorkspace {
        org_id: org,
        organizations,
        valuation_active: false,
        items: Vec::new(),
        warehouses: Vec::new(),
        lots: Vec::new(),
        standards: Vec::new(),
        loss_accounts: Vec::new(),
        failed_inspections: Vec::new(),
        nonconformances: Vec::new(),
    };
    let Some(org) = org else {
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok(workspace);
    };
    let valuation = valuation_settings(&mut tx, org).await?;
    let records = sqlx::query!(
        r#"SELECT id,code,inspection_id,item_id,lot_id,warehouse_id,quarantine_warehouse_id,
                  quantity::text AS "quantity!",allocated::text AS "allocated!",reason,row_version,created_at
           FROM manufacturing_nonconformances WHERE org_id=$1 ORDER BY created_at DESC,id DESC"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let decided = sqlx::query!(
        r#"SELECT id,nonconformance_id,kind,code,quantity::text AS "quantity!",reason,status,row_version,
                  entry_id,release_entry_id,output_lot_id,inspection_id,loss_account_id,components,created_at
           FROM manufacturing_dispositions WHERE org_id=$1 ORDER BY created_at,id"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let scrapped: Vec<Uuid> = decided
        .iter()
        .filter(|d| d.kind == "SCRAP")
        .map(|d| d.entry_id)
        .collect();
    let costs = if decided.is_empty() {
        Vec::new()
    } else {
        sqlx::query!(
            r#"SELECT m.entry_id,sum(-v.amount)::text AS "amount!" FROM inventory_valuation_movements v
               JOIN stock_movements m ON m.id=v.movement_id
               WHERE m.entry_id=ANY($1) AND m.quantity<0 GROUP BY m.entry_id"#,
            &scrapped
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    };
    workspace.valuation_active = valuation.is_some();
    workspace.items = sqlx::query_as!(
        NcItem,
        "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    workspace.warehouses = sqlx::query_as!(
        NcWarehouse,
        "SELECT id,code,name,quarantine FROM manufacturing_warehouses
         WHERE org_id=$1 AND custody_supplier_id IS NULL ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    workspace.lots = sqlx::query_as!(
        NcLot,
        "SELECT id,item_id,code FROM inventory_lots WHERE org_id=$1 ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    workspace.standards = sqlx::query!(
        r#"SELECT id,code,item_id,checks AS "checks: Json<Vec<QualityCheck>>"
           FROM manufacturing_quality_standards WHERE org_id=$1 ORDER BY code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|r| NcStandard {
        id: r.id,
        code: r.code,
        item_id: r.item_id,
        checks: r.checks.0,
    })
    .collect();
    if let Some(settings) = &valuation {
        let excluded = [
            settings.cogs_account_id,
            settings.adjustment_account_id,
            settings.price_variance_account_id,
        ];
        workspace.loss_accounts = sqlx::query_as!(
            NcAccount,
            "SELECT id,code,name FROM finance_accounts
             WHERE type='EXPENSE' AND active=true AND is_bank=false ORDER BY code"
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .into_iter()
        .filter(|a| !excluded.contains(&a.id))
        .collect();
    }
    workspace.failed_inspections = failed_inspections(&mut tx, org, None).await?;
    let mut nonconformances = Vec::with_capacity(records.len());
    for row in records {
        let own: Vec<_> = decided
            .iter()
            .filter(|d| d.nonconformance_id == row.id)
            .collect();
        let open = scaled(&row.quantity)? - scaled(&row.allocated)?;
        let status = if open > 0 {
            "OPEN"
        } else if own.iter().any(|d| d.status == "REWORKED") {
            "IN_REWORK"
        } else {
            "CLOSED"
        };
        let mut dispositions = Vec::with_capacity(own.len());
        for d in own {
            dispositions.push(NcDisposition {
                id: d.id,
                kind: d.kind.clone(),
                code: d.code.clone(),
                quantity: d.quantity.clone(),
                reason: d.reason.clone(),
                status: d.status.clone(),
                row_version: d.row_version,
                entry_id: d.entry_id,
                release_entry_id: d.release_entry_id,
                output_lot_id: d.output_lot_id,
                inspection_id: d.inspection_id,
                loss_account_id: d.loss_account_id,
                amount: costs
                    .iter()
                    .find(|c| c.entry_id == d.entry_id)
                    .map(|c| c.amount.clone()),
                components: d.components.clone(),
                created_at: timestamp(d.created_at)?,
            });
        }
        nonconformances.push(NcRecord {
            parent_disposition_id: decided
                .iter()
                .find(|d| d.inspection_id == Some(row.inspection_id))
                .map(|d| d.id),
            open: decimal(open),
            status: status.into(),
            created_at: timestamp(row.created_at)?,
            id: row.id,
            code: row.code,
            inspection_id: row.inspection_id,
            item_id: row.item_id,
            lot_id: row.lot_id,
            warehouse_id: row.warehouse_id,
            quarantine_warehouse_id: row.quarantine_warehouse_id,
            quantity: row.quantity,
            reason: row.reason,
            row_version: row.row_version,
            dispositions,
        });
    }
    workspace.nonconformances = nonconformances;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(workspace)
}

struct Held {
    id: Uuid,
    item_id: Uuid,
    lot_id: Option<Uuid>,
    warehouse_id: Uuid,
    quarantine_warehouse_id: Uuid,
    quantity: String,
    allocated: String,
    row_version: i32,
}

async fn load(tx: &mut Tx, org: Uuid, target: &DispositionTarget) -> Result<Held, ApiProblem> {
    let row = sqlx::query_as!(
        Held,
        r#"SELECT id,item_id,lot_id,warehouse_id,quarantine_warehouse_id,quantity::text AS "quantity!",
                  allocated::text AS "allocated!",row_version
           FROM manufacturing_nonconformances WHERE id=$1 AND org_id=$2"#,
        parse_id(&target.nonconformance_id)?,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직의 부적합을 선택하세요."))?;
    if i64::from(row.row_version) != target.row_version {
        return Err(stale());
    }
    Ok(row)
}

async fn allocate(tx: &mut Tx, row: &Held, quantity: &str) -> Result<(), ApiProblem> {
    let allocated = scaled(&row.allocated)? + scaled(quantity)?;
    if allocated > scaled(&row.quantity)? {
        return Err(conflict("남은 격리 수량을 초과해 처리할 수 없습니다."));
    }
    sqlx::query_scalar!(
        "UPDATE manufacturing_nonconformances SET allocated=$1::text::numeric,row_version=row_version+1
         WHERE id=$2 AND row_version=$3 RETURNING id",
        decimal(allocated),
        row.id,
        row.row_version
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(stale)?;
    Ok(())
}

struct NewDisposition<'a> {
    nonconformance_id: Uuid,
    kind: &'a str,
    code: Option<&'a str>,
    quantity: &'a str,
    reason: &'a str,
    status: &'a str,
    components: Value,
    entry_id: Uuid,
    output_lot_id: Option<Uuid>,
    loss_account_id: Option<Uuid>,
}

async fn record(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    row: NewDisposition<'_>,
) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!(
        "INSERT INTO manufacturing_dispositions(org_id,nonconformance_id,kind,code,quantity,reason,status,
            components,entry_id,output_lot_id,loss_account_id,created_by)
         VALUES ($1,$2,$3,$4,$5::text::numeric,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (org_id,code) DO NOTHING RETURNING id",
        org,
        row.nonconformance_id,
        row.kind,
        row.code,
        row.quantity,
        row.reason,
        row.status,
        row.components,
        row.entry_id,
        row.output_lot_id,
        row.loss_account_id,
        actor.actor_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 등록된 재작업 지시 코드입니다."))
}

fn negative(quantity: &str) -> String {
    format!("-{quantity}")
}

/// 격리 수량을 내보낸다. 목적 창고가 없으면 폐기다.
#[allow(clippy::too_many_arguments)]
async fn leave_quarantine(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    item: Uuid,
    quarantine: Uuid,
    lot: Option<Uuid>,
    quantity: &str,
    target: Option<Uuid>,
    loss_account_id: Option<Uuid>,
) -> Result<StockEntryRef, ApiProblem> {
    let mut lines = vec![StockLine {
        item_id: item,
        warehouse_id: quarantine,
        quantity: negative(quantity),
    }];
    if let Some(target) = target {
        lines.push(StockLine {
            item_id: item,
            warehouse_id: target,
            quantity: quantity.to_owned(),
        });
    }
    let lots = lot.map(|lot| {
        vec![LotAllocation {
            item_id: item.to_string(),
            warehouse_id: quarantine.to_string(),
            direction: "OUT".into(),
            quantity: quantity.to_owned(),
            lot_id: Some(lot.to_string()),
            new_lot: None,
        }]
    });
    post_entry(
        tx,
        actor,
        org,
        EntryDetails {
            kind: if target.is_some() {
                "QUARANTINE_RELEASE"
            } else {
                "SCRAP"
            }
            .into(),
            ..EntryDetails::default()
        },
        &lines,
        None,
        lots.as_deref(),
        None,
        loss_account_id,
    )
    .await
}

pub(super) async fn execute(
    pool: &PgPool,
    session: &Actor,
    input: NonconformanceCommand,
) -> Result<Value, ApiProblem> {
    let operation = format!("manufacturing.nonconformance.{}", input.name());
    let payload = input.hash_input();
    let input = &input;
    let operation = operation.as_str();
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |mut tx, actor| async move {
            let access = match manufacturing_scope(session, &actor) {
                Ok(access) => access,
                Err(e) => return (tx, Err(e)),
            };
            // TS는 원문 조직 ID를 문자열로 비교한다.
            if !access.all
                && access.id.map(|id| id.to_string()).as_deref() != Some(input.org_id.as_str())
            {
                return (tx, Err(forbidden()));
            }
            let org = match parse_id(&input.org_id) {
                Ok(org) => org,
                Err(_) => return (tx, Err(forbidden())),
            };
            let exists = sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", org)
                .fetch_optional(&mut *tx)
                .await;
            match exists {
                Ok(Some(_)) => {}
                Ok(None) => return (tx, Err(forbidden())),
                Err(e) => return (tx, Err(db_error(&e))),
            }
            // 모든 처리가 조직 재고 잠금을 공유해 수량을 초과 소비할 수 없다.
            if let Err(e) = lock_inventory(&mut tx, org).await {
                return (tx, Err(e));
            }
            let current = &actor;
            command::run(
                tx,
                &actor,
                operation,
                &input.request_id,
                &payload,
                &["quantity", "status"],
                |mut tx| async move {
                    let result = apply(&mut tx, current, org, &input.action).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    action: &NcAction,
) -> Result<Value, ApiProblem> {
    match action {
        NcAction::Create {
            code,
            inspection_id,
            lot_id,
            warehouse_id,
            quarantine_warehouse_id,
            quantity,
            reason,
        } => {
            let inspection = failed_inspections(tx, org, Some(parse_id(inspection_id)?))
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| invalid("이 조직의 부적합 판정 생산 검사를 선택하세요."))?;
            let tracked = sqlx::query_scalar!(
                "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND item_id=$2",
                org,
                inspection.item_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .is_some();
            let lot = inspection
                .lots
                .iter()
                .find(|row| lot_id.as_deref() == Some(row.lot_id.to_string().as_str()));
            if tracked && lot.is_none() {
                return Err(invalid("검사한 생산 실적의 완제품 로트를 선택하세요."));
            }
            if !tracked && lot_id.is_some() {
                return Err(invalid("로트를 추적하지 않는 품목입니다."));
            }
            let remaining = lot.map_or(&inspection.remaining, |l| &l.remaining);
            if scaled(quantity)? > scaled(remaining)? {
                return Err(conflict("검사한 생산 수량보다 많이 격리할 수 없습니다."));
            }
            let warehouse = parse_id(warehouse_id)?;
            let quarantine = parse_id(quarantine_warehouse_id)?;
            require_warehouses(tx, org, &[warehouse]).await?;
            sqlx::query_scalar!(
                "SELECT id FROM manufacturing_warehouses
                 WHERE id=$1 AND org_id=$2 AND quarantine=true AND custody_supplier_id IS NULL",
                quarantine,
                org
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| invalid("이 조직의 격리 창고를 선택하세요."))?;
            let item = inspection.item_id;
            let lots = lot_id.as_ref().map(|lot| {
                vec![LotAllocation {
                    item_id: item.to_string(),
                    warehouse_id: warehouse_id.clone(),
                    direction: "OUT".into(),
                    quantity: quantity.clone(),
                    lot_id: Some(lot.clone()),
                    new_lot: None,
                }]
            });
            let entry = post_entry(
                tx,
                actor,
                org,
                EntryDetails {
                    kind: "QUARANTINE".into(),
                    ..EntryDetails::default()
                },
                &[
                    StockLine {
                        item_id: item,
                        warehouse_id: warehouse,
                        quantity: negative(quantity),
                    },
                    StockLine {
                        item_id: item,
                        warehouse_id: quarantine,
                        quantity: quantity.clone(),
                    },
                ],
                None,
                lots.as_deref(),
                None,
                None,
            )
            .await?;
            let lot_uuid = lot_id.as_deref().map(parse_id).transpose()?;
            let id = sqlx::query_scalar!(
                "INSERT INTO manufacturing_nonconformances(org_id,code,inspection_id,item_id,lot_id,warehouse_id,
                    quarantine_warehouse_id,entry_id,quantity,reason,created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric,$10,$11) ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                inspection.id,
                item,
                lot_uuid,
                warehouse,
                quarantine,
                entry.id,
                quantity,
                reason,
                actor.actor_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록된 부적합 코드입니다."))?;
            Ok(json!({ "id": id, "entryId": entry.id }))
        }
        NcAction::Rework {
            target,
            code,
            components,
            lot_allocations,
        } => {
            let row = load(tx, org, target).await?;
            allocate(tx, &row, &target.quantity).await?;
            // TS처럼 원문 품목 ID 문자열로 중복과 재작업 품목을 판정한다.
            let item_text = row.item_id.to_string();
            let mut seen = std::collections::HashSet::new();
            if components
                .iter()
                .any(|c| c.item_id == item_text || !seen.insert(c.item_id.as_str()))
            {
                return Err(invalid(
                    "추가 자재는 재작업 품목과 다른 품목을 한 번씩 입력하세요.",
                ));
            }
            let mut lines = vec![StockLine {
                item_id: row.item_id,
                warehouse_id: row.quarantine_warehouse_id,
                quantity: negative(&target.quantity),
            }];
            if !components.is_empty() {
                let ids = components
                    .iter()
                    .map(|c| parse_id(&c.item_id))
                    .collect::<Result<Vec<_>, _>>()?;
                let known = sqlx::query_scalar!(
                    r#"SELECT count(*) AS "count!" FROM manufacturing_items WHERE org_id=$1 AND id=ANY($2)"#,
                    org,
                    &ids
                )
                .fetch_one(&mut **tx)
                .await
                .map_err(|e| db_error(&e))?;
                if usize::try_from(known).ok() != Some(ids.len()) {
                    return Err(invalid("이 조직에 등록된 추가 자재를 선택하세요."));
                }
                let warehouses = components
                    .iter()
                    .map(|c| parse_id(&c.warehouse_id))
                    .collect::<Result<Vec<_>, _>>()?;
                require_warehouses(tx, org, &warehouses).await?;
                for (c, (item, warehouse)) in components.iter().zip(ids.into_iter().zip(warehouses))
                {
                    lines.push(StockLine {
                        item_id: item,
                        warehouse_id: warehouse,
                        quantity: negative(&c.quantity),
                    });
                }
            }
            lines.push(StockLine {
                item_id: row.item_id,
                warehouse_id: row.quarantine_warehouse_id,
                quantity: target.quantity.clone(),
            });
            let submitted = lot_allocations.clone().unwrap_or_default();
            if submitted.iter().any(|line| line.item_id == item_text) {
                return Err(invalid("재작업 품목의 로트는 부적합 로트로 배부됩니다."));
            }
            let mut allocations = submitted;
            let mut output_code = None;
            if let Some(lot) = row.lot_id {
                let source = sqlx::query!(
                    r#"SELECT code,manufactured_on::text AS "manufactured_on!",expires_on::text AS expires_on
                       FROM inventory_lots WHERE id=$1"#,
                    lot
                )
                .fetch_one(&mut **tx)
                .await
                .map_err(|e| db_error(&e))?;
                let code = format!("{}-{code}", source.code);
                let quarantine = row.quarantine_warehouse_id.to_string();
                allocations.push(LotAllocation {
                    item_id: item_text.clone(),
                    warehouse_id: quarantine.clone(),
                    direction: "OUT".into(),
                    quantity: target.quantity.clone(),
                    lot_id: Some(lot.to_string()),
                    new_lot: None,
                });
                allocations.push(LotAllocation {
                    item_id: item_text.clone(),
                    warehouse_id: quarantine,
                    direction: "IN".into(),
                    quantity: target.quantity.clone(),
                    lot_id: None,
                    new_lot: Some(LotMetadata {
                        code: code.clone(),
                        manufactured_on: source.manufactured_on,
                        expires_on: source.expires_on.filter(|e| !e.is_empty()),
                    }),
                });
                output_code = Some(code);
            }
            let entry = post_entry(
                tx,
                actor,
                org,
                EntryDetails {
                    kind: "REWORK".into(),
                    ..EntryDetails::default()
                },
                &lines,
                None,
                (!allocations.is_empty()).then_some(allocations.as_slice()),
                None,
                None,
            )
            .await?;
            let output_lot_id = match &output_code {
                Some(code) => sqlx::query_scalar!(
                    "SELECT id FROM inventory_lots WHERE org_id=$1 AND item_id=$2 AND code=$3",
                    org,
                    row.item_id,
                    code
                )
                .fetch_optional(&mut **tx)
                .await
                .map_err(|e| db_error(&e))?,
                None => None,
            };
            let id = record(
                tx,
                actor,
                org,
                NewDisposition {
                    nonconformance_id: row.id,
                    kind: "REWORK",
                    code: Some(code),
                    quantity: &target.quantity,
                    reason: &target.reason,
                    status: "REWORKED",
                    components: json!(components),
                    entry_id: entry.id,
                    output_lot_id,
                    loss_account_id: None,
                },
            )
            .await?;
            Ok(json!({ "id": id, "entryId": entry.id }))
        }
        NcAction::Reinspect {
            disposition_id,
            row_version,
            standard_id,
            readings,
        } => {
            reinspect(
                tx,
                actor,
                org,
                disposition_id,
                *row_version,
                standard_id,
                readings,
            )
            .await
        }
        NcAction::Scrap {
            target,
            loss_account_id,
        } => {
            let row = load(tx, org, target).await?;
            let valued = valuation_settings(tx, org).await?.is_some();
            if valued != loss_account_id.is_some() {
                return Err(invalid(if valued {
                    "폐기 손실을 기록할 비용 계정을 선택하세요."
                } else {
                    "재고평가 개시 전에는 손실 계정을 선택하지 않습니다."
                }));
            }
            let loss = loss_account_id.as_deref().map(parse_id).transpose()?;
            dispose(tx, actor, org, &row, target, None, loss).await
        }
        NcAction::Release { target } => {
            let row = load(tx, org, target).await?;
            require_warehouses(tx, org, &[row.warehouse_id]).await?;
            dispose(tx, actor, org, &row, target, Some(row.warehouse_id), None).await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn dispose(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    row: &Held,
    target: &DispositionTarget,
    destination: Option<Uuid>,
    loss_account_id: Option<Uuid>,
) -> Result<Value, ApiProblem> {
    allocate(tx, row, &target.quantity).await?;
    let entry = leave_quarantine(
        tx,
        actor,
        org,
        row.item_id,
        row.quarantine_warehouse_id,
        row.lot_id,
        &target.quantity,
        destination,
        loss_account_id,
    )
    .await?;
    let id = record(
        tx,
        actor,
        org,
        NewDisposition {
            nonconformance_id: row.id,
            kind: if destination.is_some() {
                "RELEASE"
            } else {
                "SCRAP"
            },
            code: None,
            quantity: &target.quantity,
            reason: &target.reason,
            status: "DONE",
            components: json!([]),
            entry_id: entry.id,
            output_lot_id: None,
            loss_account_id,
        },
    )
    .await?;
    Ok(json!({ "id": id, "entryId": entry.id }))
}

#[allow(clippy::too_many_arguments)]
async fn reinspect(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    disposition_id: &str,
    row_version: i64,
    standard_id: &str,
    readings: &[InspectionReading],
) -> Result<Value, ApiProblem> {
    let found = sqlx::query!(
        r#"SELECT d.id,d.code AS "disposition_code?",d.quantity::text AS "quantity!",d.status,d.row_version,
                  d.entry_id,d.output_lot_id,n.code,n.item_id,n.warehouse_id,n.quarantine_warehouse_id
           FROM manufacturing_dispositions d JOIN manufacturing_nonconformances n ON n.id=d.nonconformance_id
           WHERE d.id=$1 AND d.org_id=$2 AND d.kind='REWORK'"#,
        parse_id(disposition_id)?,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직의 재작업 지시를 선택하세요."))?;
    if i64::from(found.row_version) != row_version {
        return Err(conflict("재작업 지시가 갱신되었습니다. 다시 조회하세요."));
    }
    if found.status != "REWORKED" {
        return Err(conflict("이미 재검사를 확정한 재작업 지시입니다."));
    }
    let standard = sqlx::query!(
        r#"SELECT id,checks AS "checks: Json<Vec<QualityCheck>>" FROM manufacturing_quality_standards
           WHERE id=$1 AND org_id=$2 AND item_id=$3"#,
        parse_id(standard_id)?,
        org,
        found.item_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("재작업 품목의 품질 기준을 선택하세요."))?;
    let findings = evaluate_checks(&standard.checks.0, readings)?;
    let passed = findings.iter().all(|f| f.passed);
    let inspection = sqlx::query_scalar!(
        "INSERT INTO manufacturing_inspections(entry_id,standard_id,passed,findings)
         VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id",
        found.entry_id,
        standard.id,
        passed,
        json!(findings)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 재검사를 확정한 재작업 지시입니다."))?;
    let mut release_entry = None;
    let mut child = None;
    if passed {
        require_warehouses(tx, org, &[found.warehouse_id]).await?;
        release_entry = Some(
            leave_quarantine(
                tx,
                actor,
                org,
                found.item_id,
                found.quarantine_warehouse_id,
                found.output_lot_id,
                &found.quantity,
                Some(found.warehouse_id),
                None,
            )
            .await?
            .id,
        );
    } else {
        let reason = findings
            .iter()
            .filter(|f| !f.passed)
            .map(|f| f.note.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let code = format!(
            "{}-{}",
            found.code,
            found.disposition_code.as_deref().unwrap_or("null")
        );
        child = Some(
            sqlx::query_scalar!(
                "INSERT INTO manufacturing_nonconformances(org_id,code,inspection_id,item_id,lot_id,warehouse_id,
                    quarantine_warehouse_id,entry_id,quantity,reason,created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric,$10,$11) ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                inspection,
                found.item_id,
                found.output_lot_id,
                found.warehouse_id,
                found.quarantine_warehouse_id,
                found.entry_id,
                found.quantity,
                reason,
                actor.actor_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("재검사 부적합 코드가 이미 사용 중입니다."))?,
        );
    }
    sqlx::query!(
        "UPDATE manufacturing_dispositions SET status=$1,inspection_id=$2,release_entry_id=$3,row_version=$4
         WHERE id=$5",
        if passed { "PASSED" } else { "FAILED" },
        inspection,
        release_entry,
        found.row_version + 1,
        found.id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({
        "id": found.id,
        "inspectionId": inspection,
        "entryId": release_entry,
        "nonconformanceId": child,
    }))
}

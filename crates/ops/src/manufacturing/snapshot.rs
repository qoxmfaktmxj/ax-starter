//! 실제 TS 조회 행은 기준정보의 orgId, 작업카드의 routingId도 포함한다.
use ax_auth::policy::permissions_for_role;
use ax_finance::valuation::valuation_settings;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    write,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    InspectionFinding, Material, Operation, QualityCheck, dto::Query, forbidden,
    manufacturing_scope, timestamp,
};

const PAGE_SIZE: i64 = 50;

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManufacturingSnapshot {
    #[schema(required)]
    org_id: Option<Uuid>,
    valuation_active: bool,
    organizations: Vec<ManufacturingOrganization>,
    items: Vec<ManufacturingItem>,
    warehouses: Vec<ManufacturingWarehouse>,
    boms: Vec<ManufacturingBom>,
    orders: Vec<ManufacturingOrder>,
    balances: Vec<ManufacturingBalance>,
    movements: Vec<ManufacturingMovement>,
    purchase_receipts: Vec<ManufacturingPurchaseReceipt>,
    standards: Vec<ManufacturingStandard>,
    production_records: Vec<ProductionRecord>,
    inspections: Vec<QualityInspection>,
    work_centers: Vec<ManufacturingWorkCenter>,
    routings: Vec<ManufacturingRouting>,
    job_cards: Vec<ManufacturingJobCard>,
    has_next: bool,
}

#[derive(Serialize, ToSchema)]
struct ManufacturingOrganization {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingItem {
    id: Uuid,
    org_id: Uuid,
    code: String,
    name: String,
    unit: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingWarehouse {
    id: Uuid,
    org_id: Uuid,
    code: String,
    name: String,
    #[schema(required)]
    custody_supplier_id: Option<Uuid>,
    quarantine: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingBom {
    id: Uuid,
    org_id: Uuid,
    code: String,
    product_id: Uuid,
    #[schema(value_type=Vec<Material>)]
    materials: Value,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingOrder {
    id: Uuid,
    org_id: Uuid,
    code: String,
    #[schema(required)]
    plan_id: Option<Uuid>,
    bom_id: Uuid,
    source_id: Uuid,
    target_id: Uuid,
    quantity: String,
    completed: String,
    row_version: i32,
    /// MES에 배포한 작업지시만 값이 있다. 작업카드와 생산 실적은 현장 기록이 대신한다.
    #[schema(required, pattern = "^(RELEASED|CLOSED)$")]
    mes: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingBalance {
    item_id: Uuid,
    warehouse_id: Uuid,
    quantity: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingMovement {
    id: Uuid,
    entry_id: Uuid,
    item_id: Uuid,
    warehouse_id: Uuid,
    quantity: String,
    kind: String,
    #[schema(required)]
    order_id: Option<Uuid>,
    #[schema(required)]
    purchase_receipt_id: Option<Uuid>,
    #[schema(required)]
    sales_delivery_id: Option<Uuid>,
    #[schema(format=DateTime)]
    created_at: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManufacturingPurchaseReceipt {
    id: Uuid,
    #[schema(required)]
    item_id: Option<Uuid>,
    pub quantity: i32,
    location: String,
    pub code: String,
    name: String,
    pub unit: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingStandard {
    id: Uuid,
    org_id: Uuid,
    code: String,
    item_id: Uuid,
    #[schema(value_type=Vec<QualityCheck>)]
    checks: Value,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProductionRecord {
    id: Uuid,
    order_id: Uuid,
    pub item_id: Uuid,
    quantity: String,
    #[schema(format=DateTime)]
    created_at: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct QualityInspection {
    id: Uuid,
    entry_id: Uuid,
    standard_id: Uuid,
    passed: bool,
    #[schema(value_type=Vec<InspectionFinding>)]
    findings: Value,
    #[schema(format=DateTime)]
    created_at: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingWorkCenter {
    id: Uuid,
    org_id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingRouting {
    id: Uuid,
    org_id: Uuid,
    code: String,
    bom_id: Uuid,
    #[schema(value_type=Vec<Operation>)]
    operations: Value,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ManufacturingJobCard {
    id: Uuid,
    order_id: Uuid,
    routing_id: Uuid,
    work_center_id: Uuid,
    ordinal: i32,
    name: String,
    #[schema(required,format=DateTime)]
    started_at: Option<String>,
    #[schema(required,format=DateTime)]
    completed_at: Option<String>,
}

pub(super) async fn receipt_rows(
    tx: &mut Tx,
    org: Uuid,
    id: Option<Uuid>,
) -> Result<Vec<ManufacturingPurchaseReceipt>, ApiProblem> {
    sqlx::query_as!(
        ManufacturingPurchaseReceipt,
        r#"SELECT r.id,i.id AS "item_id?",r.quantity,r.location,l.code,l.name,l.unit
           FROM purchase_receipts r JOIN purchase_orders p ON p.id=r.order_id
           JOIN approval_requests a ON a.id=p.approval_id
           JOIN purchase_lines l ON l.approval_id=p.approval_id AND l.source_line_id=r.source_line_id
           LEFT JOIN manufacturing_items i ON i.org_id=a.org_id AND i.code=l.code AND i.unit=l.unit
           LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
           WHERE a.org_id=$1 AND a.status='APPROVED' AND p.confirmed_at IS NOT NULL AND e.id IS NULL
             AND ($2::uuid IS NULL OR r.id=$2) ORDER BY r.received_at,r.id"#,
        org,
        id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub(super) async fn production_rows(
    tx: &mut Tx,
    org: Uuid,
    id: Option<Uuid>,
) -> Result<Vec<ProductionRecord>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT e.id,e.order_id AS "order_id!",m.item_id,m.quantity::text AS "quantity!",e.created_at
           FROM stock_entries e JOIN stock_movements m ON m.entry_id=e.id
           WHERE e.org_id=$1 AND e.kind='PRODUCTION' AND m.quantity>0 AND ($2::uuid IS NULL OR e.id=$2)
           ORDER BY e.created_at DESC,e.id DESC"#,
        org,
        id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|r| {
            Ok(ProductionRecord {
                id: r.id,
                order_id: r.order_id,
                item_id: r.item_id,
                quantity: r.quantity,
                created_at: timestamp(r.created_at)?,
            })
        })
        .collect()
}

async fn movements(
    tx: &mut Tx,
    org: Uuid,
    page: i64,
) -> Result<(Vec<ManufacturingMovement>, bool), ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT m.id,m.entry_id,m.item_id,m.warehouse_id,m.quantity::text AS "quantity!",e.kind,
                  e.order_id,e.purchase_receipt_id,e.sales_delivery_id,e.created_at
           FROM stock_movements m JOIN stock_entries e ON e.id=m.entry_id
           WHERE e.org_id=$1 ORDER BY e.created_at DESC,e.id DESC,m.id DESC LIMIT $2 OFFSET $3"#,
        org,
        PAGE_SIZE + 1,
        (page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = rows.len() > PAGE_SIZE as usize;
    let mut movements = Vec::new();
    for r in rows.into_iter().take(PAGE_SIZE as usize) {
        movements.push(ManufacturingMovement {
            id: r.id,
            entry_id: r.entry_id,
            item_id: r.item_id,
            warehouse_id: r.warehouse_id,
            quantity: r.quantity,
            kind: r.kind,
            order_id: r.order_id,
            purchase_receipt_id: r.purchase_receipt_id,
            sales_delivery_id: r.sales_delivery_id,
            created_at: timestamp(r.created_at)?,
        });
    }
    Ok((movements, has_next))
}

async fn cards(tx: &mut Tx, org: Uuid) -> Result<Vec<ManufacturingJobCard>, ApiProblem> {
    let rows = sqlx::query!(
        "SELECT c.id,c.order_id,c.routing_id,c.work_center_id,c.ordinal,c.name,c.started_at,c.completed_at
         FROM manufacturing_job_cards c JOIN manufacturing_orders o ON o.id=c.order_id
         WHERE o.org_id=$1 ORDER BY o.code,c.ordinal",
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|r| {
            Ok(ManufacturingJobCard {
                id: r.id,
                order_id: r.order_id,
                routing_id: r.routing_id,
                work_center_id: r.work_center_id,
                ordinal: r.ordinal,
                name: r.name,
                started_at: r.started_at.map(timestamp).transpose()?,
                completed_at: r.completed_at.map(timestamp).transpose()?,
            })
        })
        .collect()
}

async fn inspections(tx: &mut Tx, org: Uuid) -> Result<Vec<QualityInspection>, ApiProblem> {
    let rows = sqlx::query!(
        "SELECT i.id,i.entry_id,i.standard_id,i.passed,i.findings,i.created_at
         FROM manufacturing_inspections i JOIN stock_entries e ON i.entry_id=e.id
         WHERE e.org_id=$1 ORDER BY i.created_at DESC,i.id DESC",
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|r| {
            Ok(QualityInspection {
                id: r.id,
                entry_id: r.entry_id,
                standard_id: r.standard_id,
                passed: r.passed,
                findings: r.findings,
                created_at: timestamp(r.created_at)?,
            })
        })
        .collect()
}

pub(super) async fn snapshot(
    pool: &PgPool,
    session: &Actor,
    query: Query,
) -> Result<ManufacturingSnapshot, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let scope = manufacturing_scope(session, &actor)?;
    let organizations = sqlx::query_as!(
        ManufacturingOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY name",
        scope.all,
        scope.id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org_id = if let Some(raw) = query.org_id {
        Some(
            organizations
                .iter()
                .find(|o| o.id.to_string() == raw)
                .ok_or_else(forbidden)?
                .id,
        )
    } else {
        organizations
            .iter()
            .find(|o| Some(o.id) == scope.id)
            .or_else(|| organizations.first())
            .map(|o| o.id)
    };
    let mut view = ManufacturingSnapshot {
        org_id,
        valuation_active: false,
        organizations,
        items: vec![],
        warehouses: vec![],
        boms: vec![],
        orders: vec![],
        balances: vec![],
        movements: vec![],
        purchase_receipts: vec![],
        standards: vec![],
        production_records: vec![],
        inspections: vec![],
        work_centers: vec![],
        routings: vec![],
        job_cards: vec![],
        has_next: false,
    };
    if let Some(org) = org_id {
        view.items = sqlx::query_as!(
            ManufacturingItem,
            "SELECT id,org_id,code,name,unit FROM manufacturing_items WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.warehouses = sqlx::query_as!(
            ManufacturingWarehouse,
            "SELECT id,org_id,code,name,custody_supplier_id,quarantine FROM manufacturing_warehouses WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.boms = sqlx::query_as!(
            ManufacturingBom,
            "SELECT id,org_id,code,product_id,materials FROM manufacturing_boms WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.orders = sqlx::query_as!(
            ManufacturingOrder,
            r#"SELECT o.id,o.org_id,o.code,o.plan_id,o.bom_id,o.source_id,o.target_id,
                      o.quantity::text AS "quantity!",o.completed::text AS "completed!",o.row_version,
                      CASE WHEN m.closed_at IS NOT NULL THEN 'CLOSED' WHEN m.order_id IS NOT NULL THEN 'RELEASED' END AS mes
               FROM manufacturing_orders o LEFT JOIN mes_orders m ON m.order_id=o.id
               WHERE o.org_id=$1 ORDER BY o.code"#,
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.balances = sqlx::query_as!(
            ManufacturingBalance,
            r#"SELECT m.item_id,m.warehouse_id,sum(m.quantity)::text AS "quantity!"
               FROM stock_movements m JOIN stock_entries e ON e.id=m.entry_id
               WHERE e.org_id=$1 GROUP BY m.item_id,m.warehouse_id ORDER BY m.item_id,m.warehouse_id"#,
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        (view.movements, view.has_next) = movements(&mut tx, org, query.page).await?;
        view.purchase_receipts = receipt_rows(&mut tx, org, None).await?;
        view.standards = sqlx::query_as!(
            ManufacturingStandard,
            "SELECT id,org_id,code,item_id,checks FROM manufacturing_quality_standards WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.production_records = production_rows(&mut tx, org, None).await?;
        view.inspections = inspections(&mut tx, org).await?;
        view.work_centers = sqlx::query_as!(
            ManufacturingWorkCenter,
            "SELECT id,org_id,code,name FROM manufacturing_work_centers WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.routings = sqlx::query_as!(
            ManufacturingRouting,
            "SELECT id,org_id,code,bom_id,operations FROM manufacturing_routings WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.job_cards = cards(&mut tx, org).await?;
        view.valuation_active = valuation_settings(&mut tx, org).await?.is_some();
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(view)
}

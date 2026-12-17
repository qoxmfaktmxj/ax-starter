//! LOT 조회, 추적, 개시(`packages/server/manufacturing/lot.ts`).
use std::collections::{HashMap, HashSet};

use ax_auth::policy::permissions_for_role;
use ax_finance::inventory::lock_inventory;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    time::{business_date, iso_date},
    validate::parse_id,
    write,
};
use ax_rules::sales::{SalesLine, SalesLineQty, remaining_sales_lines};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    lot_dto::{LotCommand, OptionsSource},
    lot_post::{
        LotDirection, LotStock, closed_production_lots, create_lot, lot_closure, lot_conflict,
        lot_invalid, lot_quantities,
    },
    manufacturing_scope,
    quantity::scaled,
    timestamp,
};

fn missing() -> ApiProblem {
    ApiProblem::not_found("이 조직의 로트 또는 원천 문서를 찾을 수 없습니다.")
}
fn denied() -> ApiProblem {
    ApiProblem::forbidden("이 조직의 로트를 조회할 수 없습니다.")
}

/// `ownsOrganization`: 원문 조직 ID를 문자열로 비교한다.
fn owns_organization(session: &Actor, current: &Actor, org: &str) -> bool {
    match (session.data_scope, current.data_scope) {
        (DataScope::All, DataScope::All) => true,
        (DataScope::Org, DataScope::Org) => {
            current.org_id.map(|id| id.to_string()).as_deref() == Some(org)
        }
        _ => false,
    }
}

async fn read_tx(pool: &PgPool) -> Result<Tx, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    Ok(tx)
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryLotRecord {
    id: Uuid,
    item_id: Uuid,
    code: String,
    manufactured_on: String,
    expires_on: Option<String>,
    production_intake_closed: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotOptions {
    tracked_item_ids: Vec<Uuid>,
    lots: Vec<InventoryLotRecord>,
    balances: Vec<LotStock>,
}

struct Scope {
    item_ids: Vec<String>,
    warehouse_id: Uuid,
    inbound_item_id: Option<String>,
}

async fn options(tx: &mut Tx, org: Uuid, scope: Option<&Scope>) -> Result<LotOptions, ApiProblem> {
    let wanted: Option<Vec<Uuid>> = scope
        .map(|s| {
            s.item_ids
                .iter()
                .map(|id| parse_id(id))
                .collect::<Result<_, _>>()
        })
        .transpose()?;
    let tracked_item_ids = sqlx::query_scalar!(
        "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND ($2::uuid[] IS NULL OR item_id=ANY($2))",
        org,
        wanted.as_deref()
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if tracked_item_ids.is_empty() {
        return Ok(LotOptions {
            tracked_item_ids,
            lots: Vec::new(),
            balances: Vec::new(),
        });
    }
    let fields = sqlx::query!(
        r#"SELECT id,item_id,code,manufactured_on::text AS "manufactured_on!",expires_on::text AS expires_on
           FROM inventory_lots WHERE org_id=$1 AND item_id=ANY($2) ORDER BY code,id"#,
        org,
        &tracked_item_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let ids: Vec<Uuid> = fields.iter().map(|r| r.id).collect();
    let closed = closed_production_lots(tx, org, &ids).await?;
    let all: Vec<InventoryLotRecord> = fields
        .into_iter()
        .map(|r| InventoryLotRecord {
            production_intake_closed: closed.contains(&r.id),
            id: r.id,
            item_id: r.item_id,
            code: r.code,
            manufactured_on: r.manufactured_on,
            expires_on: r.expires_on,
        })
        .collect();
    let warehouses = scope.map(|s| [s.warehouse_id]);
    let mut balances = Vec::new();
    for row in lot_quantities(
        tx,
        org,
        Some(&ids),
        warehouses.as_ref().map(|w| w.as_slice()),
    )
    .await?
    {
        if scaled(&row.quantity)? > 0 {
            balances.push(row);
        }
    }
    let Some(scope) = scope else {
        return Ok(LotOptions {
            tracked_item_ids,
            lots: all,
            balances,
        });
    };
    let holding: HashSet<Uuid> = balances.iter().map(|b| b.lot_id).collect();
    let today = iso_date(business_date(OffsetDateTime::now_utc()));
    let included: Vec<InventoryLotRecord> = all
        .into_iter()
        .filter(|lot| {
            scope.inbound_item_id.as_deref() == Some(lot.item_id.to_string().as_str())
                || (holding.contains(&lot.id)
                    && lot
                        .expires_on
                        .as_deref()
                        .is_none_or(|e| e >= today.as_str()))
        })
        .collect();
    let allowed: HashSet<Uuid> = included.iter().map(|l| l.id).collect();
    Ok(LotOptions {
        tracked_item_ids,
        lots: included,
        balances: balances
            .into_iter()
            .filter(|b| allowed.contains(&b.lot_id))
            .collect(),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ItemRef {
    item_id: String,
}

pub(super) async fn read_options(
    pool: &PgPool,
    session: &Actor,
    org_raw: &str,
    source: OptionsSource,
) -> Result<LotOptions, ApiProblem> {
    let mut tx = read_tx(pool).await?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    if !owns_organization(session, &actor, org_raw) {
        return Err(denied());
    }
    let org = parse_id(org_raw)?;
    let result = match source {
        OptionsSource::Manufacturing => {
            manufacturing_scope(session, &actor)?;
            options(&mut tx, org, None).await?
        }
        OptionsSource::Sales {
            source_id,
            warehouse_id,
            item_ids,
        } => {
            write::require_grant(session, &actor, Permission::SalesManage)?;
            let order = sqlx::query!(
                r#"SELECT id,lines AS "lines: Json<Vec<SalesLine>>" FROM sales_documents
                   WHERE org_id=$1 AND id=$2 AND kind='order'"#,
                org,
                parse_id(&source_id)?
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            let warehouse = sqlx::query_scalar!(
                "SELECT id FROM manufacturing_warehouses
                 WHERE id=$1 AND org_id=$2 AND custody_supplier_id IS NULL AND quarantine=false",
                parse_id(&warehouse_id)?,
                org
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            let (Some(order), Some(warehouse)) = (order, warehouse) else {
                return Err(missing());
            };
            let deliveries = sqlx::query_scalar!(
                r#"SELECT lines AS "lines: Json<Vec<SalesLineQty>>" FROM sales_documents
                   WHERE org_id=$1 AND kind='delivery' AND source_id=$2"#,
                org,
                order.id
            )
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            let used: Vec<Vec<SalesLineQty>> = deliveries.into_iter().map(|d| d.0).collect();
            let remaining = remaining_sales_lines(&order.lines.0, &used);
            let selected =
                item_ids.unwrap_or_else(|| remaining.iter().map(|l| l.item_id.clone()).collect());
            if selected
                .iter()
                .any(|id| !remaining.iter().any(|l| l.item_id == *id))
            {
                return Err(missing());
            }
            options(
                &mut tx,
                org,
                Some(&Scope {
                    item_ids: selected,
                    warehouse_id: warehouse,
                    inbound_item_id: None,
                }),
            )
            .await?
        }
        OptionsSource::Subcontract { receive, order_id } => {
            write::require_grant(session, &actor, Permission::SubcontractManage)?;
            let order = sqlx::query!(
                r#"SELECT source_id,custody_id,product AS "product: Json<ItemRef>",materials AS "materials: Json<Vec<ItemRef>>"
                   FROM subcontract_orders WHERE org_id=$1 AND id=$2"#,
                org,
                parse_id(&order_id)?
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(missing)?;
            let mut item_ids: Vec<String> =
                order.materials.0.into_iter().map(|m| m.item_id).collect();
            if receive {
                item_ids.push(order.product.0.item_id.clone());
            }
            options(
                &mut tx,
                org,
                Some(&Scope {
                    item_ids,
                    warehouse_id: if receive {
                        order.custody_id
                    } else {
                        order.source_id
                    },
                    inbound_item_id: receive.then(|| order.product.0.item_id.clone()),
                }),
            )
            .await?
        }
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TraceLink {
    entry_id: Uuid,
    source_lot_id: Uuid,
    target_lot_id: Uuid,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TraceOpening {
    lot_id: Uuid,
    warehouse_id: Uuid,
    quantity: String,
    opened_at: String,
    reference: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TraceMovement {
    lot_id: Uuid,
    entry_id: Uuid,
    kind: String,
    item_id: Uuid,
    warehouse_id: Uuid,
    quantity: String,
    created_at: String,
    purchase_receipt_id: Option<Uuid>,
    sales_delivery_id: Option<Uuid>,
    order_id: Option<Uuid>,
    subcontract_order_id: Option<Uuid>,
    source_reference: Option<String>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TraceQuality {
    lot_id: Uuid,
    nonconformance_id: Uuid,
    code: String,
    event: String,
    quantity: String,
    created_at: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotTrace {
    /// 요청 원문(대소문자 유지)이다.
    root_lot_id: String,
    upstream_lot_ids: Vec<Uuid>,
    downstream_lot_ids: Vec<Uuid>,
    links: Vec<TraceLink>,
    openings: Vec<TraceOpening>,
    movements: Vec<TraceMovement>,
    quality: Vec<TraceQuality>,
}

async fn read_trace(tx: &mut Tx, org: Uuid, raw: &str) -> Result<LotTrace, ApiProblem> {
    let root = parse_id(raw)?;
    sqlx::query_scalar!(
        "SELECT id FROM inventory_lots WHERE org_id=$1 AND id=$2",
        org,
        root
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let upstream = lot_closure(tx, org, root, LotDirection::Upstream).await?;
    let downstream = lot_closure(tx, org, root, LotDirection::Downstream).await?;
    let mut related = vec![root];
    // TS는 원문 루트 ID와 DB ID 문자열로 관련 로트를 판정한다.
    let mut named = vec![raw.to_owned()];
    for id in upstream.iter().chain(&downstream) {
        if !related.contains(id) {
            related.push(*id);
        }
        if !named.contains(&id.to_string()) {
            named.push(id.to_string());
        }
    }
    let is_related = |id: &Uuid| named.contains(&id.to_string());
    let openings = sqlx::query!(
        r#"SELECT o.lot_id,o.warehouse_id,o.quantity::text AS "quantity!",t.opened_at,t.reference
           FROM inventory_lot_openings o JOIN inventory_lots l ON o.lot_id=l.id
           JOIN inventory_lot_tracking t ON t.org_id=l.org_id AND t.item_id=l.item_id
           WHERE l.org_id=$1 AND o.lot_id=ANY($2) ORDER BY o.lot_id,o.warehouse_id"#,
        org,
        &related
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let links = sqlx::query_as!(
        TraceLink,
        "SELECT l.entry_id,l.source_lot_id,l.target_lot_id FROM inventory_lot_links l
         JOIN stock_entries e ON l.entry_id=e.id
         WHERE e.org_id=$1 AND l.source_lot_id=ANY($2) AND l.target_lot_id=ANY($2)",
        org,
        &related
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 부적합 격리와 처리 수불의 원천 문서는 부적합 코드나 재작업 코드다.
    let events = sqlx::query!(
        r#"SELECT m.lot_id,e.id AS entry_id,e.kind,s.item_id,s.warehouse_id,m.quantity::text AS "quantity!",
                  e.created_at,e.purchase_receipt_id,coalesce(e.sales_delivery_id,r.delivery_id) AS sales_delivery_id,
                  e.order_id,so.order_id AS "subcontract_order_id?",mo.code AS "work_order_code?",
                  d.number::bigint AS "delivery_number?",r.number::bigint AS "return_sequence?",
                  sc.number::bigint AS "subcontract_number?",po.number::bigint AS "purchase_number?",
                  pr.number::bigint AS "purchase_return_number?",q.code AS "quarantine_code?",
                  coalesce(dp.code,ds.code) AS disposition_code
           FROM inventory_lot_movements m
           JOIN stock_movements s ON m.movement_id=s.id
           JOIN stock_entries e ON s.entry_id=e.id
           LEFT JOIN sales_returns r ON r.stock_entry_id=e.id
           LEFT JOIN subcontract_operations so ON so.entry_id=e.id
           LEFT JOIN subcontract_orders sc ON sc.id=so.order_id
           LEFT JOIN manufacturing_orders mo ON mo.id=e.order_id
           LEFT JOIN sales_documents d ON d.id=e.sales_delivery_id
           LEFT JOIN purchase_receipts rc ON rc.id=e.purchase_receipt_id
           LEFT JOIN purchase_orders po ON po.id=rc.order_id
           LEFT JOIN purchase_returns pr ON pr.stock_entry_id=e.id
           LEFT JOIN manufacturing_nonconformances q ON q.entry_id=e.id
           LEFT JOIN manufacturing_dispositions dp ON dp.entry_id=e.id OR dp.release_entry_id=e.id
           LEFT JOIN manufacturing_nonconformances ds ON ds.id=dp.nonconformance_id
           WHERE e.org_id=$1 AND m.lot_id=ANY($2)
           ORDER BY e.created_at DESC,e.id DESC,m.lot_id,m.movement_id"#,
        org,
        &related
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let quarantined = sqlx::query!(
        r#"SELECT id,code,lot_id AS "lot_id!",quantity::text AS "quantity!",created_at
           FROM manufacturing_nonconformances WHERE org_id=$1 AND lot_id=ANY($2)"#,
        org,
        &related
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let disposed = sqlx::query!(
        r#"SELECT d.nonconformance_id,d.kind,d.code AS "disposition_code?",d.quantity::text AS "quantity!",
                  d.created_at,d.output_lot_id,n.code,n.lot_id,i.passed AS "passed?",i.created_at AS "inspected_at?"
           FROM manufacturing_dispositions d
           JOIN manufacturing_nonconformances n ON d.nonconformance_id=n.id
           LEFT JOIN manufacturing_inspections i ON i.id=d.inspection_id
           WHERE d.org_id=$1 AND (n.lot_id=ANY($2) OR d.output_lot_id=ANY($2))"#,
        org,
        &related
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut quality = Vec::new();
    for row in quarantined {
        quality.push(TraceQuality {
            lot_id: row.lot_id,
            nonconformance_id: row.id,
            code: row.code,
            event: "QUARANTINE".into(),
            quantity: row.quantity,
            created_at: timestamp(row.created_at)?,
        });
    }
    for row in disposed {
        let code = row.disposition_code.unwrap_or(row.code);
        if let Some(lot) = row.lot_id.filter(is_related) {
            quality.push(TraceQuality {
                lot_id: lot,
                nonconformance_id: row.nonconformance_id,
                code: code.clone(),
                event: row.kind.clone(),
                quantity: row.quantity.clone(),
                created_at: timestamp(row.created_at)?,
            });
        }
        let (Some(output), Some(at)) = (row.output_lot_id.filter(is_related), row.inspected_at)
        else {
            continue;
        };
        let at = timestamp(at)?;
        let passed = row.passed == Some(true);
        let event = |name: &str| TraceQuality {
            lot_id: output,
            nonconformance_id: row.nonconformance_id,
            code: code.clone(),
            event: name.into(),
            quantity: row.quantity.clone(),
            created_at: at.clone(),
        };
        quality.push(event(if passed {
            "REINSPECTION_PASS"
        } else {
            "REINSPECTION_FAIL"
        }));
        if passed {
            quality.push(event("RELEASE"));
        }
    }
    quality.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    let mut movements = Vec::new();
    for row in events {
        let number = |kind: DocumentKind, n: Option<i64>| n.map(|n| document_number(kind, n));
        movements.push(TraceMovement {
            source_reference: row
                .work_order_code
                .or_else(|| number(DocumentKind::SalesReturn, row.return_sequence))
                .or_else(|| number(DocumentKind::SalesDelivery, row.delivery_number))
                .or_else(|| number(DocumentKind::Subcontract, row.subcontract_number))
                .or_else(|| number(DocumentKind::PurchaseReturn, row.purchase_return_number))
                .or_else(|| number(DocumentKind::PurchaseOrder, row.purchase_number))
                .or(row.quarantine_code)
                .or(row.disposition_code),
            lot_id: row.lot_id,
            entry_id: row.entry_id,
            kind: row.kind,
            item_id: row.item_id,
            warehouse_id: row.warehouse_id,
            quantity: row.quantity,
            created_at: timestamp(row.created_at)?,
            purchase_receipt_id: row.purchase_receipt_id,
            sales_delivery_id: row.sales_delivery_id,
            order_id: row.order_id,
            subcontract_order_id: row.subcontract_order_id,
        });
    }
    Ok(LotTrace {
        root_lot_id: raw.to_owned(),
        upstream_lot_ids: upstream,
        downstream_lot_ids: downstream,
        links,
        openings: openings
            .into_iter()
            .map(|r| {
                Ok(TraceOpening {
                    lot_id: r.lot_id,
                    warehouse_id: r.warehouse_id,
                    quantity: r.quantity,
                    opened_at: timestamp(r.opened_at)?,
                    reference: r.reference,
                })
            })
            .collect::<Result<_, ApiProblem>>()?,
        movements,
        quality,
    })
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotOrganization {
    id: Uuid,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotItem {
    id: Uuid,
    code: String,
    name: String,
    unit: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotWarehouse {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpeningStock {
    item_id: Uuid,
    warehouse_id: Uuid,
    quantity: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LotTracking {
    item_id: Uuid,
    opened_at: String,
    reference: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryLotWorkspace {
    org_id: Option<Uuid>,
    organizations: Vec<LotOrganization>,
    tracked_item_ids: Vec<Uuid>,
    lots: Vec<InventoryLotRecord>,
    balances: Vec<LotStock>,
    items: Vec<LotItem>,
    warehouses: Vec<LotWarehouse>,
    opening_balances: Vec<OpeningStock>,
    tracking: Vec<LotTracking>,
    trace: Option<LotTrace>,
}

async fn stock_balances(
    tx: &mut Tx,
    org: Uuid,
    item: Option<Uuid>,
) -> Result<Vec<OpeningStock>, ApiProblem> {
    sqlx::query_as!(
        OpeningStock,
        r#"SELECT m.item_id,m.warehouse_id,sum(m.quantity)::text AS "quantity!"
           FROM stock_movements m JOIN stock_entries e ON m.entry_id=e.id
           WHERE e.org_id=$1 AND ($2::uuid IS NULL OR m.item_id=$2)
           GROUP BY m.item_id,m.warehouse_id HAVING sum(m.quantity)<>0"#,
        org,
        item
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    selection: Option<String>,
    lot: Option<String>,
) -> Result<InventoryLotWorkspace, ApiProblem> {
    let mut tx = read_tx(pool).await?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let auth = manufacturing_scope(session, &actor)?;
    let organizations = sqlx::query_as!(
        LotOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY code",
        auth.all,
        auth.id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org = match &selection {
        Some(raw) => Some(
            organizations
                .iter()
                .find(|o| o.id.to_string() == *raw)
                .map(|o| o.id)
                .ok_or_else(denied)?,
        ),
        None => organizations
            .iter()
            .find(|o| Some(o.id) == auth.id)
            .or(organizations.first())
            .map(|o| o.id),
    };
    let Some(org) = org else {
        return Ok(InventoryLotWorkspace {
            org_id: None,
            organizations,
            tracked_item_ids: Vec::new(),
            lots: Vec::new(),
            balances: Vec::new(),
            items: Vec::new(),
            warehouses: Vec::new(),
            opening_balances: Vec::new(),
            tracking: Vec::new(),
            trace: None,
        });
    };
    let lot_options = options(&mut tx, org, None).await?;
    let items = sqlx::query_as!(
        LotItem,
        "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let warehouses = sqlx::query_as!(
        LotWarehouse,
        "SELECT id,code,name FROM manufacturing_warehouses WHERE org_id=$1 ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let tracked = sqlx::query!(
        "SELECT item_id,opened_at,reference FROM inventory_lot_tracking WHERE org_id=$1",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let opening_balances = stock_balances(&mut tx, org, None)
        .await?
        .into_iter()
        .filter(|r| !lot_options.tracked_item_ids.contains(&r.item_id))
        .collect();
    let tracking = tracked
        .into_iter()
        .map(|r| {
            Ok(LotTracking {
                item_id: r.item_id,
                opened_at: timestamp(r.opened_at)?,
                reference: r.reference,
            })
        })
        .collect::<Result<_, ApiProblem>>()?;
    let trace = match lot {
        Some(raw) => Some(read_trace(&mut tx, org, &raw).await?),
        None => None,
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(InventoryLotWorkspace {
        org_id: Some(org),
        organizations,
        tracked_item_ids: lot_options.tracked_item_ids,
        lots: lot_options.lots,
        balances: lot_options.balances,
        items,
        warehouses,
        opening_balances,
        tracking,
        trace,
    })
}

pub(super) async fn open(
    pool: &PgPool,
    session: &Actor,
    input: LotCommand,
) -> Result<Value, ApiProblem> {
    let operation = "manufacturing.lot.open";
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |mut tx, actor| async move {
            if let Err(e) = manufacturing_scope(session, &actor) {
                return (tx, Err(e));
            }
            if !owns_organization(session, &actor, &input.org_id) {
                return (tx, Err(denied()));
            }
            let org = match parse_id(&input.org_id) {
                Ok(org) => org,
                Err(e) => return (tx, Err(e)),
            };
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
                &["reference", "balances"],
                |mut tx| async move {
                    let result = apply_open(&mut tx, current, org, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn apply_open(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    input: &LotCommand,
) -> Result<Value, ApiProblem> {
    let item = parse_id(&input.item_id)?;
    sqlx::query_scalar!(
        "SELECT id FROM manufacturing_items WHERE org_id=$1 AND id=$2",
        org,
        item
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let existing = sqlx::query_scalar!(
        "SELECT item_id FROM inventory_lot_tracking WHERE org_id=$1 AND item_id=$2",
        org,
        item
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if existing.is_some() {
        return Err(lot_conflict("이미 로트 추적을 개시한 품목입니다."));
    }
    let opening = stock_balances(tx, org, Some(item)).await?;
    // 창고별 합계. 키는 TS와 같이 원문 창고 ID다.
    let mut quantities: HashMap<String, i128> = HashMap::new();
    let mut distinct = HashSet::new();
    for row in &input.balances {
        if !distinct.insert(format!("{}{}", row.warehouse_id, row.lot.code)) {
            return Err(lot_invalid(
                "같은 창고에 같은 로트의 개시 수량을 중복 입력할 수 없습니다.",
            ));
        }
        *quantities.entry(row.warehouse_id.clone()).or_insert(0) += scaled(&row.quantity)?;
    }
    let mut matches = opening.len() == quantities.len();
    for row in &opening {
        let expected = scaled(&row.quantity)?;
        if quantities.get(&row.warehouse_id.to_string()) != Some(&expected) {
            matches = false;
        }
    }
    if !matches {
        return Err(lot_conflict(
            "창고별 로트 개시 수량이 현재 재고 원장과 일치해야 합니다.",
        ));
    }
    let actor_id = actor.actor_id;
    sqlx::query!(
        "INSERT INTO inventory_lot_tracking(org_id,item_id,opened_by,reference) VALUES ($1,$2,$3,$4)",
        org,
        item,
        actor_id,
        input.reference
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let today = iso_date(business_date(OffsetDateTime::now_utc()));
    let mut created: HashMap<String, (Uuid, String, Option<String>)> = HashMap::new();
    let mut rows: Vec<(Uuid, Uuid, String)> = Vec::new();
    for row in &input.balances {
        let lot = match created.get(&row.lot.code) {
            Some((id, made, expires)) => {
                if *made != row.lot.manufactured_on || *expires != row.lot.expires_on {
                    return Err(lot_invalid(
                        "여러 창고에 배부하는 같은 로트의 제조일과 유효기한이 일치해야 합니다.",
                    ));
                }
                *id
            }
            None => {
                let id = create_lot(tx, org, item, &row.lot, &today).await?;
                created.insert(
                    row.lot.code.clone(),
                    (
                        id,
                        row.lot.manufactured_on.clone(),
                        row.lot.expires_on.clone(),
                    ),
                );
                id
            }
        };
        rows.push((lot, parse_id(&row.warehouse_id)?, row.quantity.clone()));
    }
    for (lot, warehouse, quantity) in rows {
        sqlx::query!(
            "INSERT INTO inventory_lot_openings(lot_id,warehouse_id,quantity) VALUES ($1,$2,$3::text::numeric)",
            lot,
            warehouse,
            quantity
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(json!({ "id": input.item_id }))
}

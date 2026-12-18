//! 외주 발주, 자재 지급, 완제품 입고(`packages/server/subcontract/service.ts`).
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    time::js_iso_string,
    validate::parse_id,
    write,
};
use ax_rules::attendance::unix_ms;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use std::collections::HashMap;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::dto::{ScAction, SubcontractCommand, SubcontractQuery};
use crate::manufacturing::{
    StockLine, SubcontractMove, post_subcontract_stock,
    quantity::{decimal, scaled},
};

const SCALE: i128 = 1_000_000;
const PAGE: i64 = 30;

fn missing() -> ApiProblem {
    ApiProblem::not_found("외주 발주 또는 기준정보를 찾을 수 없습니다.")
}
fn version_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "VERSION_CONFLICT")
}

struct Access {
    all: bool,
    org_id: Option<Uuid>,
}

/// service.ts:35-50. `session`은 요청 시점 Actor, `current`는 재조회한 현재 계정이다.
fn scope(session: &Actor, current: &Actor) -> Result<Access, ApiProblem> {
    write::require_grant(session, current, Permission::SubcontractManage)?;
    if session.data_scope == DataScope::All && current.data_scope == DataScope::All {
        return Ok(Access {
            all: true,
            org_id: current.org_id,
        });
    }
    if session.data_scope == DataScope::Org
        && current.data_scope == DataScope::Org
        && current.org_id.is_some()
        && session.org_id == current.org_id
    {
        return Ok(Access {
            all: false,
            org_id: current.org_id,
        });
    }
    Err(ApiProblem::forbidden(
        "외주를 처리할 조직 권한이 필요합니다.",
    ))
}

fn timestamp(value: OffsetDateTime) -> Result<String, ApiProblem> {
    js_iso_string(unix_ms(value)).ok_or_else(ApiProblem::internal)
}

/// 10^-12 단위 수량을 Decimal toFixed()처럼 뒤 0 없이 쓴다.
fn decimal12(value: i128) -> String {
    let sign = if value < 0 { "-" } else { "" };
    let abs = value.unsigned_abs();
    let unit = 1_000_000_000_000u128;
    let (whole, fraction) = (abs / unit, abs % unit);
    if fraction == 0 {
        return format!("{sign}{whole}");
    }
    let digits = format!("{fraction:012}");
    format!("{sign}{whole}.{}", digits.trim_end_matches('0'))
}

/// service.ts:61-74 materialQuantity. 결과는 10^-6 단위다.
fn material_quantity(per_unit: &str, quantity: i128) -> Result<i128, ApiProblem> {
    let required = scaled(per_unit)? * quantity;
    if required <= 0
        || required % SCALE != 0
        || required >= 1_000_000_000_000_000_000 * SCALE * SCALE
    {
        return Err(ApiProblem::invalid(
            "BOM 자재 수량은 소수점 여섯 자리 또는 원장 수량 범위를 초과할 수 없습니다.",
        ));
    }
    Ok(required / SCALE)
}

#[derive(Debug, Serialize, Deserialize, ToSchema, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SubcontractItem {
    #[schema(format = Uuid)]
    item_id: String,
    label: String,
    unit: String,
}

#[derive(Debug, Serialize, Deserialize, ToSchema, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StoredMaterial {
    #[schema(format = Uuid)]
    item_id: String,
    label: String,
    unit: String,
    per_unit: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderMaterial {
    #[schema(format = Uuid)]
    item_id: String,
    label: String,
    unit: String,
    per_unit: String,
    custody: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubcontractMovement {
    id: Uuid,
    entry_id: Uuid,
    #[schema(pattern = "^(send|receive)$")]
    kind: String,
    quantity: String,
    date: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubcontractOrder {
    id: Uuid,
    number: String,
    supplier: String,
    bom: String,
    source: String,
    custody: String,
    target: String,
    source_id: Uuid,
    custody_id: Uuid,
    target_id: Uuid,
    product: SubcontractItem,
    materials: Vec<OrderMaterial>,
    quantity: String,
    sent: String,
    received: String,
    unsent: String,
    outstanding: String,
    receivable: String,
    row_version: i32,
    #[schema(pattern = "^(OPEN|IN_PROGRESS|COMPLETE)$")]
    status: &'static str,
    movements: Vec<SubcontractMovement>,
}

#[derive(Serialize, ToSchema)]
pub struct ScOrganization {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
pub struct ScMaster {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
pub struct ScBom {
    id: Uuid,
    code: String,
    product: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SubcontractWorkspace {
    org_id: Option<Uuid>,
    organizations: Vec<ScOrganization>,
    suppliers: Vec<ScMaster>,
    warehouses: Vec<ScMaster>,
    boms: Vec<ScBom>,
    orders: Vec<SubcontractOrder>,
    has_next: bool,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    raw: Option<&str>,
) -> Result<SubcontractWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let access = scope(session, &actor)?;
    let query = SubcontractQuery::parse(raw)?;
    // TS는 원문 조직 ID를 문자열로 비교한다.
    let own = access.org_id.map(|id| id.to_string());
    if !access.all
        && let Some(requested) = &query.org_id
        && Some(requested) != own.as_ref()
    {
        return Err(missing());
    }
    let organizations = sqlx::query_as!(
        ScOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY code",
        access.all,
        access.org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let selected = query
        .org_id
        .clone()
        .or(own)
        .or_else(|| organizations.first().map(|o| o.id.to_string()));
    let Some(selected) = selected else {
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok(SubcontractWorkspace {
            org_id: None,
            organizations,
            suppliers: Vec::new(),
            warehouses: Vec::new(),
            boms: Vec::new(),
            orders: Vec::new(),
            has_next: false,
        });
    };
    let org = organizations
        .iter()
        .find(|o| o.id.to_string() == selected)
        .map(|o| o.id)
        .ok_or_else(missing)?;
    let records = sqlx::query!(
        r#"SELECT o.id,o.number,o.source_id,o.custody_id,o.target_id,
                  o.product AS "product: Json<SubcontractItem>",
                  o.materials AS "materials: Json<Vec<StoredMaterial>>",
                  o.quantity::text AS "quantity!",o.sent::text AS "sent!",o.received::text AS "received!",
                  o.row_version,s.name AS supplier,b.code AS bom,src.name AS source,
                  tgt.name AS target,cus.name AS custody
           FROM subcontract_orders o
           JOIN purchase_suppliers s ON o.supplier_id=s.id
           JOIN manufacturing_boms b ON o.bom_id=b.id
           JOIN manufacturing_warehouses src ON o.source_id=src.id
           JOIN manufacturing_warehouses tgt ON o.target_id=tgt.id
           JOIN manufacturing_warehouses cus ON o.custody_id=cus.id
           WHERE o.org_id=$1 ORDER BY o.number DESC LIMIT 31 OFFSET $2"#,
        org,
        (query.page - 1) * PAGE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = records.len() > PAGE as usize;
    let visible = &records[..records.len().min(PAGE as usize)];
    let ids = visible.iter().map(|r| r.id).collect::<Vec<_>>();
    let recent = sqlx::query!(
        r#"SELECT id,order_id,entry_id,kind,quantity::text AS "quantity!",created_at
           FROM subcontract_operations WHERE order_id=ANY($1::uuid[])
           ORDER BY created_at DESC,id DESC LIMIT 100"#,
        &ids
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let suppliers = sqlx::query_as!(
        ScMaster,
        "SELECT id,code,name FROM purchase_suppliers WHERE active ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let warehouses = sqlx::query_as!(
        ScMaster,
        "SELECT id,code,name FROM manufacturing_warehouses WHERE org_id=$1 AND custody_supplier_id IS NULL ORDER BY code",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let boms = sqlx::query_as!(
        ScBom,
        r#"SELECT b.id,b.code,i.name AS product FROM manufacturing_boms b
           JOIN manufacturing_items i ON b.product_id=i.id WHERE b.org_id=$1 ORDER BY b.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let mut orders = Vec::with_capacity(visible.len());
    for r in visible {
        let total = scaled(&r.quantity)?;
        let sent = scaled(&r.sent)?;
        let received = scaled(&r.received)?;
        let open = sent - received;
        let materials = r
            .materials
            .0
            .iter()
            .map(|m| {
                Ok(OrderMaterial {
                    item_id: m.item_id.clone(),
                    label: m.label.clone(),
                    unit: m.unit.clone(),
                    per_unit: m.per_unit.clone(),
                    custody: decimal12(open * scaled(&m.per_unit)?),
                })
            })
            .collect::<Result<Vec<_>, ApiProblem>>()?;
        let movements = recent
            .iter()
            .filter(|m| m.order_id == r.id)
            .map(|m| {
                Ok(SubcontractMovement {
                    id: m.id,
                    entry_id: m.entry_id,
                    kind: m.kind.clone(),
                    quantity: decimal(scaled(&m.quantity)?),
                    date: timestamp(m.created_at)?,
                })
            })
            .collect::<Result<Vec<_>, ApiProblem>>()?;
        orders.push(SubcontractOrder {
            id: r.id,
            number: document_number(DocumentKind::Subcontract, r.number),
            supplier: r.supplier.clone(),
            bom: r.bom.clone(),
            source: r.source.clone(),
            custody: r.custody.clone(),
            target: r.target.clone(),
            source_id: r.source_id,
            custody_id: r.custody_id,
            target_id: r.target_id,
            product: r.product.0.clone(),
            materials,
            quantity: decimal(total),
            sent: decimal(sent),
            received: decimal(received),
            unsent: decimal(total - sent),
            outstanding: decimal(total - received),
            receivable: decimal(open),
            row_version: r.row_version,
            status: if received == total {
                "COMPLETE"
            } else if sent == 0 {
                "OPEN"
            } else {
                "IN_PROGRESS"
            },
            movements,
        });
    }
    Ok(SubcontractWorkspace {
        org_id: Some(org),
        organizations,
        suppliers,
        warehouses,
        boms,
        orders,
        has_next,
    })
}

pub(super) async fn execute(
    pool: &PgPool,
    session: &Actor,
    input: SubcontractCommand,
) -> Result<Value, ApiProblem> {
    let operation = format!("subcontract.{}", input.name());
    let payload = input.hash_input();
    let input = &input;
    let operation = operation.as_str();
    let changed: &[&str] = match input.action {
        ScAction::Order { .. } => &[
            "supplierId",
            "bomId",
            "quantity",
            "sourceId",
            "custodyId",
            "targetId",
        ],
        ScAction::Move { .. } => &["quantity", "entryId", "rowVersion"],
    };
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |tx, actor| async move {
            let access = match scope(session, &actor) {
                Ok(access) => access,
                Err(e) => return (tx, Err(e)),
            };
            // TS는 원문 조직 ID를 문자열로 비교한다.
            if !access.all
                && access.org_id.map(|id| id.to_string()).as_deref() != Some(input.org_id.as_str())
            {
                return (tx, Err(missing()));
            }
            let org = match parse_id(&input.org_id) {
                Ok(org) => org,
                Err(e) => return (tx, Err(e)),
            };
            let current = &actor;
            command::run(
                tx,
                &actor,
                operation,
                &input.request_id,
                &payload,
                changed,
                |mut tx| async move {
                    let result = apply(&mut tx, current, org, input).await;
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
    input: &SubcontractCommand,
) -> Result<Value, ApiProblem> {
    let quantity = scaled(&input.quantity)?;
    match &input.action {
        ScAction::Order {
            supplier_id,
            bom_id,
            source_id,
            target_id,
        } => {
            let supplier = sqlx::query!(
                "SELECT id,name FROM purchase_suppliers WHERE id=$1 AND active FOR SHARE",
                parse_id(supplier_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let bom = sqlx::query!(
                r#"SELECT id,product_id,materials AS "materials: Json<Vec<BomMaterial>>"
                   FROM manufacturing_boms WHERE org_id=$1 AND id=$2"#,
                org,
                parse_id(bom_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let (Some(supplier), Some(bom)) = (supplier, bom) else {
                return Err(missing());
            };
            // TS는 원문 ID 문자열로 중복을 없앤 뒤 조회 행 수와 비교한다.
            let mut internal = vec![source_id.as_str()];
            if target_id != source_id {
                internal.push(target_id);
            }
            let ids = internal
                .iter()
                .map(|id| parse_id(id))
                .collect::<Result<Vec<_>, _>>()?;
            let allowed = sqlx::query_scalar!(
                r#"SELECT count(*) AS "n!" FROM manufacturing_warehouses
                   WHERE org_id=$1 AND id=ANY($2::uuid[]) AND custody_supplier_id IS NULL"#,
                org,
                &ids
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            if allowed as usize != internal.len() {
                return Err(missing());
            }
            let mut wanted = vec![bom.product_id];
            for line in &bom.materials.0 {
                wanted.push(parse_id(&line.item_id).map_err(|_| missing())?);
            }
            let catalog = sqlx::query!(
                "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 AND id=ANY($2::uuid[])",
                org,
                &wanted
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let by_id = catalog
                .iter()
                .map(|i| (i.id.to_string(), i))
                .collect::<HashMap<_, _>>();
            let label = |id: &str| {
                by_id.get(id).map(|i| SubcontractItem {
                    item_id: i.id.to_string(),
                    label: format!("{} / {}", i.code, i.name),
                    unit: i.unit.clone(),
                })
            };
            let product = label(&bom.product_id.to_string()).ok_or_else(missing)?;
            let mut materials = Vec::with_capacity(bom.materials.0.len());
            for line in &bom.materials.0 {
                let item = label(&line.item_id).ok_or_else(missing)?;
                material_quantity(&line.quantity, quantity)?;
                materials.push(StoredMaterial {
                    item_id: item.item_id,
                    label: item.label,
                    unit: item.unit,
                    per_unit: line.quantity.clone(),
                });
            }
            sqlx::query!(
                r#"INSERT INTO manufacturing_warehouses(org_id,code,name,custody_supplier_id)
                   VALUES($1,$2,$3,$4) ON CONFLICT (org_id,custody_supplier_id) DO NOTHING"#,
                org,
                format!("SUB-{}", supplier.id),
                format!("{} / 수탁", supplier.name),
                supplier.id
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let custody = sqlx::query_scalar!(
                "SELECT id FROM manufacturing_warehouses WHERE org_id=$1 AND custody_supplier_id=$2",
                org,
                supplier.id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let order = sqlx::query!(
                r#"INSERT INTO subcontract_orders(org_id,supplier_id,bom_id,product,materials,custody_id,
                                                  source_id,target_id,quantity,created_by)
                   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric,$10) RETURNING id,number"#,
                org,
                supplier.id,
                bom.id,
                Json(&product) as _,
                Json(&materials) as _,
                custody,
                ids[0],
                parse_id(target_id)?,
                decimal(quantity),
                actor.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({
                "id": order.id,
                "number": document_number(DocumentKind::Subcontract, order.number),
            }))
        }
        ScAction::Move {
            send,
            order_id,
            row_version,
            lot_allocations,
        } => {
            let order = sqlx::query!(
                r#"SELECT id,number,supplier_id,source_id,custody_id,target_id,row_version,
                          product AS "product: Json<SubcontractItem>",
                          materials AS "materials: Json<Vec<StoredMaterial>>",
                          quantity::text AS "quantity!",sent::text AS "sent!",received::text AS "received!"
                   FROM subcontract_orders WHERE org_id=$1 AND id=$2 FOR UPDATE"#,
                org,
                parse_id(order_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(missing)?;
            if i64::from(order.row_version) != *row_version {
                return Err(version_conflict(
                    "외주 발주 상태가 변경됐습니다. 다시 조회하세요.",
                ));
            }
            let sent = scaled(&order.sent)?;
            let received = scaled(&order.received)?;
            if *send && sent + quantity > scaled(&order.quantity)? {
                return Err(version_conflict("미지급 수량을 초과할 수 없습니다."));
            }
            if !*send && received + quantity > sent {
                return Err(version_conflict(
                    "지급 자재로 입고할 수 있는 수량을 초과했습니다.",
                ));
            }
            let mut lines = Vec::new();
            for material in &order.materials.0 {
                let qty = material_quantity(&material.per_unit, quantity)?;
                let item_id = parse_id(&material.item_id)?;
                lines.push(StockLine {
                    item_id,
                    warehouse_id: if *send {
                        order.source_id
                    } else {
                        order.custody_id
                    },
                    quantity: decimal(-qty),
                });
                if *send {
                    lines.push(StockLine {
                        item_id,
                        warehouse_id: order.custody_id,
                        quantity: decimal(qty),
                    });
                }
            }
            if !*send {
                lines.push(StockLine {
                    item_id: parse_id(&order.product.0.item_id)?,
                    warehouse_id: order.target_id,
                    quantity: decimal(quantity),
                });
            }
            let entry = post_subcontract_stock(
                tx,
                actor,
                org,
                order.supplier_id,
                order.custody_id,
                if *send {
                    SubcontractMove::Send
                } else {
                    SubcontractMove::Receipt
                },
                &lines,
                lot_allocations.as_deref(),
            )
            .await?;
            let kind = if *send { "send" } else { "receive" };
            let posted = sqlx::query_scalar!(
                r#"INSERT INTO subcontract_operations(order_id,kind,quantity,entry_id,created_by)
                   VALUES($1,$2,$3::text::numeric,$4,$5) RETURNING id"#,
                order.id,
                kind,
                decimal(quantity),
                entry.id,
                actor.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            let (next_sent, next_received) = if *send {
                (sent + quantity, received)
            } else {
                (sent, received + quantity)
            };
            sqlx::query!(
                r#"UPDATE subcontract_orders SET sent=$2::text::numeric,received=$3::text::numeric,
                          row_version=$4 WHERE id=$1"#,
                order.id,
                decimal(next_sent),
                decimal(next_received),
                order.row_version + 1
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({
                "id": posted,
                "number": document_number(DocumentKind::Subcontract, order.number),
            }))
        }
    }
}

/// BOM materials jsonb(`{itemId, quantity}`).
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BomMaterial {
    item_id: String,
    quantity: String,
}

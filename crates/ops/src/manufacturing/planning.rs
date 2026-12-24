//! 생산계획(`packages/server/manufacturing/planning.ts`, `sales-demand.ts`).
use std::collections::{HashMap, HashSet};

use ax_auth::policy::permissions_for_role;
use ax_finance::inventory::lock_inventory;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    validate::parse_id,
    write,
};
use ax_rules::sales::{SalesLine, SalesLineQty, remaining_sales_lines};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    NewWorkOrder, create_work_order, forbidden, manufacturing_scope,
    plan_dto::{PlanAction, PlanDemand, PlanningCommand, demand_json},
    plan_math::{
        Bom, BomMaterial, Ledger, PlanProduct, add, expand, has_duplicate, plan_invalid, qty, times,
    },
    require_warehouses,
};

fn plan_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PRODUCTION_PLAN_CONFLICT")
}

/// `requireOrg`: 조직 한정 사용자는 원문 조직 ID가 같아야 하고, 조직이 있어야 한다.
async fn require_org(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    raw: &str,
) -> Result<Uuid, ApiProblem> {
    let access = manufacturing_scope(session, current)?;
    if !access.all && access.id.map(|id| id.to_string()).as_deref() != Some(raw) {
        return Err(forbidden());
    }
    sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", parse_id(raw)?)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(forbidden)
}

struct SalesSource {
    id: Uuid,
    lines: Vec<SalesLine>,
}

/// `pendingSalesLines`: 수주별 미납 행.
async fn pending_sales_lines(
    tx: &mut Tx,
    org: Uuid,
    sources: &[SalesSource],
) -> Result<HashMap<Uuid, Vec<SalesLine>>, ApiProblem> {
    if sources.is_empty() {
        return Ok(HashMap::new());
    }
    let ids: Vec<Uuid> = sources.iter().map(|s| s.id).collect();
    let rows = sqlx::query!(
        r#"SELECT source_id,lines AS "lines: Json<Vec<SalesLineQty>>" FROM sales_documents
           WHERE org_id=$1 AND kind='delivery' AND source_id=ANY($2::uuid[])"#,
        org,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut children: HashMap<Uuid, Vec<Vec<SalesLineQty>>> = HashMap::new();
    for row in rows {
        if let Some(source) = row.source_id {
            children.entry(source).or_default().push(row.lines.0);
        }
    }
    Ok(sources
        .iter()
        .map(|s| {
            let used = children.get(&s.id).map(Vec::as_slice).unwrap_or_default();
            (s.id, remaining_sales_lines(&s.lines, used))
        })
        .collect())
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanWorkOrder {
    id: Uuid,
    code: String,
    target_id: Uuid,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProductionPlan {
    id: Uuid,
    org_id: Uuid,
    code: String,
    sales_order_id: Option<Uuid>,
    source_id: Uuid,
    target_id: Uuid,
    demand: Value,
    calculation: Value,
    status: String,
    row_version: i32,
    sales_order_number: Option<String>,
    work_orders: Vec<PlanWorkOrder>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanSalesLine {
    item_id: String,
    quantity: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanSalesOrder {
    id: Uuid,
    number: String,
    lines: Vec<PlanSalesLine>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PlanningRegister {
    plans: Vec<ProductionPlan>,
    sales_orders: Vec<PlanSalesOrder>,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    org_raw: &str,
) -> Result<PlanningRegister, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let org = require_org(&mut tx, session, &actor, org_raw).await?;
    let plans = sqlx::query!(
        r#"SELECT p.id,p.org_id,p.code,p.sales_order_id,p.source_id,p.target_id,p.demand,p.calculation,
                  p.status,p.row_version,s.number AS "sales_number?"
           FROM manufacturing_plans p LEFT JOIN sales_documents s ON s.id=p.sales_order_id
           WHERE p.org_id=$1 ORDER BY p.code DESC"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let unavailable: HashSet<Option<Uuid>> = plans
        .iter()
        .filter(|p| p.status != "CANCELLED")
        .map(|p| p.sales_order_id)
        .collect();
    let sales = sqlx::query!(
        r#"SELECT id,number,lines AS "lines: Json<Vec<SalesLine>>" FROM sales_documents
           WHERE org_id=$1 AND kind='order' ORDER BY number DESC"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let sources: Vec<SalesSource> = sales
        .iter()
        .map(|s| SalesSource {
            id: s.id,
            lines: s.lines.0.clone(),
        })
        .collect();
    let pending = pending_sales_lines(&mut tx, org, &sources).await?;
    let generated = sqlx::query!(
        r#"SELECT id,code,plan_id AS "plan_id!",target_id FROM manufacturing_orders
           WHERE org_id=$1 AND plan_id IS NOT NULL ORDER BY code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(PlanningRegister {
        plans: plans
            .into_iter()
            .map(|p| ProductionPlan {
                work_orders: generated
                    .iter()
                    .filter(|o| o.plan_id == p.id)
                    .map(|o| PlanWorkOrder {
                        id: o.id,
                        code: o.code.clone(),
                        target_id: o.target_id,
                    })
                    .collect(),
                id: p.id,
                org_id: p.org_id,
                code: p.code,
                sales_order_id: p.sales_order_id,
                source_id: p.source_id,
                target_id: p.target_id,
                demand: p.demand,
                calculation: p.calculation,
                status: p.status,
                row_version: p.row_version,
                sales_order_number: p
                    .sales_number
                    .map(|n| document_number(DocumentKind::SalesOrder, n)),
            })
            .collect(),
        sales_orders: sales
            .into_iter()
            .filter(|s| {
                !unavailable.contains(&Some(s.id))
                    && pending.get(&s.id).is_some_and(|l| !l.is_empty())
            })
            .map(|s| PlanSalesOrder {
                id: s.id,
                number: document_number(DocumentKind::SalesOrder, s.number),
                lines: pending
                    .get(&s.id)
                    .map(|lines| {
                        lines
                            .iter()
                            .map(|l| PlanSalesLine {
                                item_id: l.item_id.clone(),
                                quantity: l.quantity.clone(),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            })
            .collect(),
    })
}

struct PlanSource<'a> {
    id: Uuid,
    source_id: &'a str,
    target_id: &'a str,
    demand: &'a PlanDemand,
}

struct Selected {
    products: Vec<PlanProduct>,
    boms: Vec<Bom>,
}

async fn selected_products(
    tx: &mut Tx,
    org: Uuid,
    demand: &PlanDemand,
    allow_fulfilled: bool,
) -> Result<Selected, ApiProblem> {
    let boms: Vec<Bom> = sqlx::query!(
        r#"SELECT id,product_id,materials AS "materials: Json<Vec<BomMaterial>>" FROM manufacturing_boms WHERE org_id=$1"#,
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|r| Bom {
        id: r.id.to_string(),
        product_id: r.product_id.to_string(),
        materials: r.materials.0,
    })
    .collect();
    let routings = sqlx::query!(
        "SELECT id,bom_id FROM manufacturing_routings WHERE org_id=$1",
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 수주 품목별 미납 수량. 키는 수주 행의 원문 품목 ID다.
    let mut by_item: Vec<(String, String)> = Vec::new();
    if demand.sales() {
        let order = demand.order_id.as_deref().unwrap_or_default();
        let sale = sqlx::query!(
            r#"SELECT id,lines AS "lines: Json<Vec<SalesLine>>" FROM sales_documents
               WHERE org_id=$1 AND kind='order' AND id=$2"#,
            org,
            parse_id(order)?
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        let remaining = match sale {
            Some(sale) => {
                let source = [SalesSource {
                    id: sale.id,
                    lines: sale.lines.0,
                }];
                pending_sales_lines(tx, org, &source)
                    .await?
                    .remove(&sale.id)
                    .unwrap_or_default()
            }
            None => Vec::new(),
        };
        if remaining.is_empty() {
            return Err(plan_conflict(
                "수주가 이미 납품되었거나 이 조직의 미납 수주가 아닙니다.",
            ));
        }
        for line in remaining {
            match by_item.iter_mut().find(|(item, _)| *item == line.item_id) {
                Some(slot) => slot.1 = line.quantity,
                None => by_item.push((line.item_id, line.quantity)),
            }
        }
    }
    let quantity_of = |item: &str| {
        by_item
            .iter()
            .find(|(i, _)| i == item)
            .map(|(_, q)| q.clone())
    };
    let active: Vec<_> = demand
        .lines
        .iter()
        .filter(|line| {
            !(demand.sales() && allow_fulfilled)
                || line
                    .item_id
                    .as_deref()
                    .is_some_and(|i| quantity_of(i).is_some())
        })
        .collect();
    if demand.sales() && active.len() != by_item.len() {
        return Err(plan_conflict(
            "수주 품목이 변경되었습니다. 새 계획을 등록하세요.",
        ));
    }
    let mut products = Vec::new();
    for line in active {
        let bom = boms
            .iter()
            .find(|b| b.id == line.bom_id)
            .ok_or_else(|| plan_invalid("이 조직의 BOM을 선택하세요."))?;
        if let Some(routing) = &line.routing_id
            && !routings
                .iter()
                .any(|r| r.id.to_string() == *routing && r.bom_id.to_string() == bom.id)
        {
            return Err(plan_invalid("이 BOM에 등록된 공정 라우팅을 선택하세요."));
        }
        let quantity = match (&line.quantity, &line.item_id) {
            (Some(q), _) => Some(q.clone()),
            (None, Some(item)) => quantity_of(item),
            (None, None) => None,
        };
        let mismatch = line.item_id.as_deref().is_some_and(|i| i != bom.product_id);
        let Some(quantity) = quantity.filter(|q| !q.is_empty() && !mismatch) else {
            return Err(plan_invalid("수주 품목과 BOM의 완제품을 맞춰 선택하세요."));
        };
        products.push(PlanProduct {
            bom: bom.clone(),
            quantity,
            routing_id: line.routing_id.clone(),
        });
    }
    if has_duplicate(&products) {
        return Err(plan_invalid(
            "계획에 같은 완제품을 중복 입력할 수 없습니다.",
        ));
    }
    products.sort_by(|a, b| a.bom.product_id.cmp(&b.bom.product_id));
    Ok(Selected { products, boms })
}

struct Calculated {
    calculation: Value,
    work: Vec<super::plan_math::Work>,
}

async fn calculate(
    tx: &mut Tx,
    org: Uuid,
    plan: PlanSource<'_>,
    allow_fulfilled: bool,
) -> Result<Calculated, ApiProblem> {
    let source = parse_id(plan.source_id)?;
    let target = parse_id(plan.target_id)?;
    require_warehouses(tx, org, &[source, target]).await?;
    let selected = selected_products(tx, org, plan.demand, allow_fulfilled).await?;
    let warehouses: Vec<Uuid> = if source == target {
        vec![source]
    } else {
        vec![source, target]
    };
    let stamped = sqlx::query!(
        r#"SELECT m.item_id,m.warehouse_id,sum(m.quantity)::text AS "quantity!"
           FROM stock_movements m JOIN stock_entries e ON m.entry_id=e.id
           WHERE e.org_id=$1 AND m.warehouse_id=ANY($2::uuid[]) GROUP BY m.item_id,m.warehouse_id"#,
        org,
        &warehouses
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut ledger = Ledger {
        stock: HashMap::new(),
        incoming: HashMap::new(),
        committed: HashMap::new(),
    };
    for row in stamped {
        ledger.stock.insert(
            format!("{}{}", row.warehouse_id, row.item_id),
            qty(&row.quantity)?,
        );
    }
    let open = sqlx::query!(
        r#"SELECT o.source_id,o.target_id,o.quantity::text AS "quantity!",o.completed::text AS "completed!",
                  b.product_id,b.materials AS "materials: Json<Vec<BomMaterial>>"
           FROM manufacturing_orders o JOIN manufacturing_boms b ON o.bom_id=b.id
           WHERE o.org_id=$1 AND o.completed<o.quantity
             AND NOT EXISTS(SELECT 1 FROM mes_orders m WHERE m.order_id=o.id AND m.closed_at IS NOT NULL)"#,
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for order in open {
        let outstanding = qty(&order.quantity)? - qty(&order.completed)?;
        add(
            &mut ledger.incoming,
            format!("{}{}", order.target_id, order.product_id),
            outstanding,
        )?;
        for material in &order.materials.0 {
            let amount =
                times(outstanding, &material.quantity, 12)?.ok_or_else(ApiProblem::internal)?;
            add(
                &mut ledger.committed,
                format!("{}{}", order.source_id, material.item_id),
                amount,
            )?;
        }
    }
    let confirmed = sqlx::query!(
        r#"SELECT p.id,p.target_id,p.calculation,s.id AS sales_id,s.lines AS "lines: Json<Vec<SalesLine>>"
           FROM manufacturing_plans p JOIN sales_documents s ON p.sales_order_id=s.id
           WHERE p.org_id=$1 AND p.status='CONVERTED' AND s.org_id=$1 AND s.kind='order'"#,
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let sources: Vec<SalesSource> = confirmed
        .iter()
        .map(|c| SalesSource {
            id: c.sales_id,
            lines: c.lines.0.clone(),
        })
        .collect();
    let pending = pending_sales_lines(tx, org, &sources).await?;
    for other in &confirmed {
        if other.id == plan.id {
            continue;
        }
        let remaining: HashMap<&str, &str> = pending
            .get(&other.sales_id)
            .map(|rows| {
                rows.iter()
                    .map(|r| (r.item_id.as_str(), r.quantity.as_str()))
                    .collect()
            })
            .unwrap_or_default();
        for product in other.calculation["products"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
        {
            let item = product["itemId"].as_str().unwrap_or_default();
            if let Some(outstanding) = remaining.get(item).filter(|q| !q.is_empty()) {
                let demand = qty(product["demand"].as_str().unwrap_or("0"))?;
                add(
                    &mut ledger.committed,
                    format!("{}{item}", other.target_id),
                    demand.min(qty(outstanding)?),
                )?;
            }
        }
    }
    let expanded = expand(
        &selected.products,
        &selected.boms,
        plan.demand.subassemblies.as_deref().unwrap_or_default(),
        plan.source_id,
        plan.target_id,
        &mut ledger,
        plan.demand.sales() && selected.products.len() < plan.demand.lines.len(),
    )?;
    Ok(Calculated {
        calculation: expanded.calculation,
        work: expanded.work,
    })
}

pub(super) async fn execute(
    pool: &PgPool,
    session: &Actor,
    input: PlanningCommand,
) -> Result<Value, ApiProblem> {
    let name = input.name();
    let op = format!("manufacturing.plan.{name}");
    let operation = op.as_str();
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |mut tx, actor| async move {
            let org = match require_org(&mut tx, session, &actor, &input.org_id).await {
                Ok(org) => org,
                Err(e) => return (tx, Err(e)),
            };
            let plan_id = match &input.action {
                PlanAction::Create { .. } => None,
                PlanAction::Refresh { plan_id, .. }
                | PlanAction::Convert { plan_id, .. }
                | PlanAction::Cancel { plan_id, .. } => Some(plan_id.as_str()),
            };
            // 판매 출고는 수주를 잠근 뒤 재고 잠금을 얻는다. 같은 순서로 잠근다.
            let locked = lock_order(&mut tx, org, input, plan_id).await;
            if let Err(e) = locked {
                return (tx, Err(e));
            }
            if let Err(e) = lock_inventory(&mut tx, org).await {
                return (tx, Err(e));
            }
            command::run(
                tx,
                &actor,
                operation,
                &input.request_id,
                &payload,
                &[name],
                |mut tx| async move {
                    let result = apply(&mut tx, org, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn lock_order(
    tx: &mut Tx,
    org: Uuid,
    input: &PlanningCommand,
    plan_id: Option<&str>,
) -> Result<(), ApiProblem> {
    let order = match (&input.action, plan_id) {
        (PlanAction::Create { demand, .. }, _) => {
            demand.order_id.as_deref().map(parse_id).transpose()?
        }
        (_, Some(plan)) => sqlx::query_scalar!(
            "SELECT sales_order_id FROM manufacturing_plans WHERE org_id=$1 AND id=$2",
            org,
            parse_id(plan)?
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .flatten(),
        _ => None,
    };
    if let Some(order) = order {
        sqlx::query!(
            "SELECT id FROM sales_documents WHERE org_id=$1 AND id=$2 FOR SHARE",
            org,
            order
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(())
}

async fn apply(tx: &mut Tx, org: Uuid, input: &PlanningCommand) -> Result<Value, ApiProblem> {
    let (plan_raw, row_version) = match &input.action {
        PlanAction::Create {
            code,
            source_id,
            target_id,
            demand,
        } => {
            let id = Uuid::new_v4();
            let calculated = calculate(
                tx,
                org,
                PlanSource {
                    id,
                    source_id,
                    target_id,
                    demand,
                },
                false,
            )
            .await?;
            let sales_order = demand.order_id.as_deref().map(parse_id).transpose()?;
            let row = sqlx::query_scalar!(
                "INSERT INTO manufacturing_plans(id,org_id,code,sales_order_id,source_id,target_id,demand,calculation)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id",
                id,
                org,
                code,
                sales_order,
                parse_id(source_id)?,
                parse_id(target_id)?,
                demand_json(demand),
                calculated.calculation
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| plan_conflict("이미 등록된 계획 코드 또는 계획이 연결된 수주입니다."))?;
            return Ok(json!({ "id": row }));
        }
        PlanAction::Refresh {
            plan_id,
            row_version,
        }
        | PlanAction::Convert {
            plan_id,
            row_version,
        }
        | PlanAction::Cancel {
            plan_id,
            row_version,
        } => (plan_id, *row_version),
    };
    let plan = sqlx::query!(
        r#"SELECT id,source_id,target_id,demand AS "demand: Json<PlanDemand>",calculation,status,row_version
           FROM manufacturing_plans WHERE org_id=$1 AND id=$2"#,
        org,
        parse_id(plan_raw)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| plan_invalid("이 조직에 등록된 생산계획을 선택하세요."))?;
    if i64::from(plan.row_version) != row_version || plan.status != "DRAFT" {
        return Err(plan_conflict(
            "생산계획 상태가 변경되었습니다. 다시 조회하세요.",
        ));
    }
    let next = plan.row_version + 1;
    if matches!(input.action, PlanAction::Cancel { .. }) {
        sqlx::query!(
            "UPDATE manufacturing_plans SET status='CANCELLED',row_version=$2 WHERE id=$1",
            plan.id,
            next
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        return Ok(json!({ "id": plan.id }));
    }
    let (source, target) = (plan.source_id.to_string(), plan.target_id.to_string());
    let calculated = calculate(
        tx,
        org,
        PlanSource {
            id: plan.id,
            source_id: &source,
            target_id: &target,
            demand: &plan.demand.0,
        },
        true,
    )
    .await?;
    if matches!(input.action, PlanAction::Refresh { .. }) {
        sqlx::query!(
            "UPDATE manufacturing_plans SET calculation=$2,row_version=$3 WHERE id=$1",
            plan.id,
            calculated.calculation,
            next
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        return Ok(json!({ "id": plan.id }));
    }
    if calculated.calculation != plan.calculation {
        return Err(plan_conflict(
            "수요 또는 가용 수량이 바뀌었습니다. 소요를 다시 계산하세요.",
        ));
    }
    let mut work_orders = Vec::new();
    for job in calculated.work {
        let id = create_work_order(
            tx,
            org,
            NewWorkOrder {
                code: format!("PL-{}-{}", plan.id.simple(), work_orders.len() + 1),
                bom_id: parse_id(&job.bom_id)?,
                routing_id: job.routing_id.as_deref().map(parse_id).transpose()?,
                source_id: plan.source_id,
                target_id: parse_id(&job.target_id)?,
                quantity: job.quantity,
                plan_id: Some(plan.id),
            },
        )
        .await?;
        work_orders.push(id);
    }
    sqlx::query!(
        "UPDATE manufacturing_plans SET status='CONVERTED',row_version=$2 WHERE id=$1",
        plan.id,
        next
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({ "id": plan.id, "workOrderIds": work_orders }))
}

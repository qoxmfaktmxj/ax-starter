use ax_auth::policy::permissions_for_role;
use ax_finance::inventory::lock_inventory;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    validate::parse_id,
    write,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    EntryDetails, NewWorkOrder, StockLine, conflict,
    dto::{Action, ManufacturingCommand},
    forbidden, invalid, orders, post_entry, quality, require_warehouses,
    snapshot::receipt_rows,
    stock::item_for_code,
};

#[derive(Debug, Clone, Copy)]
pub struct ManufacturingAccess {
    pub all: bool,
    pub id: Option<Uuid>,
}

pub fn manufacturing_scope(
    session: &Actor,
    current: &Actor,
) -> Result<ManufacturingAccess, ApiProblem> {
    write::require_grant(session, current, Permission::ManufacturingManage)?;
    let all = match (session.data_scope, current.data_scope) {
        (DataScope::All, DataScope::All) => true,
        (DataScope::Org, DataScope::Org) if current.org_id.is_some() => false,
        _ => return Err(forbidden()),
    };
    Ok(ManufacturingAccess {
        all,
        id: current.org_id,
    })
}

async fn target(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    raw: &str,
) -> Result<Uuid, ApiProblem> {
    let access = manufacturing_scope(session, current)?;
    if !access.all && access.id.map(|id| id.to_string()).as_deref() != Some(raw) {
        return Err(forbidden());
    }
    let org = sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", parse_id(raw)?)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(forbidden)?;
    // 조직 잠금만 DB가 돌려준 UUID로 통일하고 멱등 해시에는 요청 원문을 유지한다.
    lock_inventory(tx, org).await?;
    Ok(org)
}

pub(super) async fn execute(
    pool: &PgPool,
    session: &Actor,
    cmd: ManufacturingCommand,
) -> Result<Value, ApiProblem> {
    let name = cmd.name();
    let op = format!("manufacturing.{name}");
    let operation = op.as_str();
    let input = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        operation,
        &[],
        |mut tx, actor| async move {
            let org = match target(&mut tx, session, &actor, &cmd.org_id).await {
                Ok(id) => id,
                Err(e) => return (tx, Err(e)),
            };
            let current = &actor;
            command::run(
                tx,
                &actor,
                operation,
                &cmd.request_id,
                &input,
                &[name],
                |mut tx| async move {
                    let result = apply(&mut tx, current, org, &cmd.action).await;
                    (tx, result.map(|id| json!({"id":id})))
                },
            )
            .await
        },
    )
    .await
}

pub(crate) async fn require_item(tx: &mut Tx, org: Uuid, item: Uuid) -> Result<(), ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM manufacturing_items WHERE id=$1 AND org_id=$2",
        item,
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("이 조직에 등록된 품목을 선택하세요."))?;
    Ok(())
}

async fn apply(tx: &mut Tx, actor: &Actor, org: Uuid, input: &Action) -> Result<Uuid, ApiProblem> {
    match input {
        Action::Item { code, name, unit } => sqlx::query_scalar!(
            "INSERT INTO manufacturing_items(org_id,code,name,unit) VALUES ($1,$2,$3,$4)
             ON CONFLICT DO NOTHING RETURNING id",
            org,
            code,
            name,
            unit
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("이미 등록된 품목 코드입니다.")),
        Action::Warehouse {
            code,
            name,
            quarantine,
        } => sqlx::query_scalar!(
            "INSERT INTO manufacturing_warehouses(org_id,code,name,quarantine) VALUES ($1,$2,$3,$4)
             ON CONFLICT DO NOTHING RETURNING id",
            org,
            code,
            name,
            quarantine.unwrap_or(false)
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("이미 등록된 창고 코드입니다.")),
        Action::Movement {
            kind,
            item_id,
            quantity,
            source_id,
            target_id,
            valuation,
            lot_allocations,
        } => {
            let valid = match (kind.as_str(), source_id, target_id) {
                ("RECEIPT", None, Some(_)) | ("ISSUE", Some(_), None) => true,
                ("TRANSFER", Some(a), Some(b)) => a != b,
                _ => false,
            };
            if !valid {
                return Err(invalid(
                    "입고는 도착 창고, 출고는 출발 창고, 이동은 서로 다른 두 창고를 선택하세요.",
                ));
            }
            let item_id = parse_id(item_id)?;
            require_item(tx, org, item_id).await?;
            let mut lines = Vec::new();
            if let Some(id) = source_id {
                lines.push(StockLine {
                    item_id,
                    warehouse_id: parse_id(id)?,
                    quantity: format!("-{quantity}"),
                });
            }
            if let Some(id) = target_id {
                lines.push(StockLine {
                    item_id,
                    warehouse_id: parse_id(id)?,
                    quantity: quantity.clone(),
                });
            }
            let ids = lines
                .iter()
                .map(|line| line.warehouse_id)
                .collect::<Vec<_>>();
            if ids.len() == 2 && ids[0] == ids[1] {
                return Err(invalid("이 조직에 등록된 창고를 선택하세요."));
            }
            require_warehouses(tx, org, &ids).await?;
            let entry = post_entry(
                tx,
                actor,
                org,
                EntryDetails {
                    kind: kind.clone(),
                    ..Default::default()
                },
                &lines,
                valuation.as_ref(),
                lot_allocations.as_deref(),
                None,
                None,
            )
            .await?;
            Ok(entry.id)
        }
        Action::PurchaseReceipt {
            receipt_id,
            target_id,
            valuation,
            lot_allocations,
        } => {
            let receipt_id = parse_id(receipt_id)?;
            let receipt = receipt_rows(tx, org, Some(receipt_id))
                .await?
                .into_iter()
                .next()
                .ok_or_else(|| conflict("이 조직에서 반영할 수 있는 구매 입고를 선택하세요."))?;
            let item_id = item_for_code(tx, org, &receipt.code, &receipt.unit).await?;
            let warehouse_id = parse_id(target_id)?;
            require_warehouses(tx, org, &[warehouse_id]).await?;
            let lines = [StockLine {
                item_id,
                warehouse_id,
                quantity: receipt.quantity.to_string(),
            }];
            let entry = post_entry(
                tx,
                actor,
                org,
                EntryDetails {
                    kind: "PURCHASE_RECEIPT".into(),
                    purchase_receipt_id: Some(receipt_id),
                    ..Default::default()
                },
                &lines,
                valuation.as_ref(),
                lot_allocations.as_deref(),
                None,
                None,
            )
            .await?;
            Ok(entry.id)
        }
        Action::Bom {
            code,
            product_id,
            materials,
        } => orders::bom(tx, org, code, product_id, materials).await,
        Action::WorkOrder {
            code,
            bom_id,
            routing_id,
            source_id,
            target_id,
            quantity,
        } => {
            orders::create_order(
                tx,
                org,
                NewWorkOrder {
                    code: code.clone(),
                    bom_id: parse_id(bom_id)?,
                    routing_id: routing_id.as_deref().map(parse_id).transpose()?,
                    source_id: parse_id(source_id)?,
                    target_id: parse_id(target_id)?,
                    quantity: quantity.clone(),
                    plan_id: None,
                },
                source_id != target_id,
            )
            .await
        }
        Action::Production {
            order_id,
            quantity,
            row_version,
            lot_allocations,
        } => {
            orders::production(
                tx,
                actor,
                org,
                parse_id(order_id)?,
                quantity,
                *row_version,
                lot_allocations.as_deref(),
            )
            .await
        }
        Action::QualityStandard {
            code,
            item_id,
            checks,
        } => quality::standard(tx, org, code, parse_id(item_id)?, checks).await,
        Action::Inspection {
            entry_id,
            standard_id,
            readings,
        } => {
            quality::inspect(
                tx,
                org,
                parse_id(entry_id)?,
                parse_id(standard_id)?,
                readings,
            )
            .await
        }
        Action::WorkCenter { code, name } => sqlx::query_scalar!(
            "INSERT INTO manufacturing_work_centers(org_id,code,name) VALUES ($1,$2,$3)
             ON CONFLICT DO NOTHING RETURNING id",
            org,
            code,
            name
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("이미 등록된 작업장 코드입니다.")),
        Action::Routing {
            code,
            bom_id,
            operations,
        } => orders::routing(tx, org, code, parse_id(bom_id)?, operations).await,
        Action::JobCard {
            card_id,
            transition,
        } => orders::card(tx, org, parse_id(card_id)?, transition).await,
    }
}

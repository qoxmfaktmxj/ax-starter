//! 승인 헤더를 먼저 잠가 직접 발주와 견적 발주, 입고에서 같은 주문 잔량을 사용한다.
use crate::{
    dto::{OrderCommand, OrderLineInput},
    number::po_number,
    service::not_found,
    snapshot::purchase_snapshot,
};
use ax_approval::ports::{OrderView, PurchaseLine};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    validate::parse_id,
    write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::{HashMap, HashSet};
use utoipa::ToSchema;
use uuid::Uuid;

const CREATE: &str = "purchase.order.create";

pub fn order_scope(current: &Actor) -> Result<Option<Uuid>, ApiProblem> {
    match (current.data_scope, current.org_id) {
        (DataScope::All, _) => Ok(None),
        (DataScope::Org, Some(org)) => Ok(Some(org)),
        _ => Err(ApiProblem::forbidden("발주 담당 조직이 필요합니다.")),
    }
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrderSourceLine {
    #[serde(flatten)]
    pub line: PurchaseLine,
    pub remaining: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OrderSource {
    pub id: Uuid,
    pub title: String,
    pub organization: String,
    pub receipt: String,
    pub orders: Vec<OrderView>,
    pub lines: Vec<OrderSourceLine>,
}

struct Header {
    id: Uuid,
    title: String,
    organization: String,
    receipt: i64,
}

impl Header {
    fn receipt(&self) -> String {
        document_number(DocumentKind::ApprovalReceipt, self.receipt)
    }
}

pub async fn approved_source(
    tx: &mut Tx,
    current: &Actor,
    approval_id: Uuid,
    lock: bool,
) -> Result<OrderSource, ApiProblem> {
    let scope = order_scope(current)?;
    let header = if lock {
        sqlx::query_as!(
            Header,
            "SELECT id,title,organization,receipt FROM approval_requests WHERE id=$1 AND kind='purchase'
             AND status='APPROVED' AND ($2::uuid IS NULL OR org_id=$2) FOR UPDATE",
            approval_id,
            scope
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Header,
            "SELECT id,title,organization,receipt FROM approval_requests WHERE id=$1 AND kind='purchase'
             AND status='APPROVED' AND ($2::uuid IS NULL OR org_id=$2)",
            approval_id,
            scope
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    let snapshot = purchase_snapshot(tx, header.id).await?;
    let mut used = HashMap::<Uuid, i64>::new();
    for line in snapshot.orders.iter().flat_map(|o| &o.lines) {
        *used.entry(line.source_line_id).or_default() += i64::from(line.quantity);
    }
    let lines = snapshot
        .lines
        .into_iter()
        .map(|line| {
            let remaining = i64::from(line.quantity)
                - used.get(&line.source_line_id).copied().unwrap_or_default();
            OrderSourceLine { line, remaining }
        })
        .collect();
    Ok(OrderSource {
        id: header.id,
        receipt: header.receipt(),
        title: header.title,
        organization: header.organization,
        orders: snapshot.orders,
        lines,
    })
}

#[derive(Serialize, ToSchema)]
pub(crate) struct PurchaseOrderSummary {
    pub(crate) id: Uuid,
    pub(crate) title: String,
    pub(crate) receipt: String,
    pub(crate) organization: String,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct PurchaseSupplier {
    pub(crate) id: Uuid,
    pub(crate) name: String,
    pub(crate) code: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OrderWorkspace {
    rows: Vec<PurchaseOrderSummary>,
    has_next: bool,
    suppliers: Vec<PurchaseSupplier>,
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    page: u32,
) -> Result<OrderWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseOrderCreate)?;
    let scope = order_scope(&actor)?;
    let headers = sqlx::query_as!(
        Header,
        "SELECT id,title,receipt,organization FROM approval_requests WHERE kind='purchase' AND status='APPROVED'
         AND ($1::uuid IS NULL OR org_id=$1) ORDER BY submitted_at DESC,id DESC LIMIT 21 OFFSET $2",
        scope,
        i64::from(page - 1) * 20
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = headers.len() > 20;
    let rows = headers
        .into_iter()
        .take(20)
        .map(|h| PurchaseOrderSummary {
            id: h.id,
            receipt: h.receipt(),
            title: h.title,
            organization: h.organization,
        })
        .collect();
    let suppliers = sqlx::query_as!(
        PurchaseSupplier,
        "SELECT id,name,code FROM purchase_suppliers WHERE active ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(OrderWorkspace {
        rows,
        has_next,
        suppliers,
    })
}

pub(crate) async fn source(
    pool: &PgPool,
    session: &Actor,
    id: &str,
) -> Result<OrderSource, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseOrderCreate)?;
    let result = approved_source(&mut tx, &actor, parse_id(id)?, false).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PurchaseOrder {
    pub id: Uuid,
    pub number: String,
    pub approval_id: Uuid,
}

pub async fn insert_order(
    tx: &mut Tx,
    current: &Actor,
    source: &OrderSource,
    supplier_id: Uuid,
    lines: &[OrderLineInput],
) -> Result<PurchaseOrder, ApiProblem> {
    let supplier = sqlx::query!(
        "SELECT id,code,name FROM purchase_suppliers WHERE id=$1 AND active FOR SHARE",
        supplier_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("활성 공급사를 선택하세요."))?;
    if lines
        .iter()
        .map(|l| &l.source_line_id)
        .collect::<HashSet<_>>()
        .len()
        != lines.len()
    {
        return Err(ApiProblem::invalid(
            "같은 요청 행을 두 번 배정할 수 없습니다.",
        ));
    }
    for line in lines {
        let item = source
            .lines
            .iter()
            .find(|row| row.line.source_line_id.to_string() == line.source_line_id)
            .ok_or_else(|| ApiProblem::invalid("원요청의 품목 행을 확인하세요."))?;
        if i64::from(line.quantity) > item.remaining {
            return Err(ApiProblem::conflict(
                "발주 가능 수량이 변경되었습니다. 최신 잔량을 확인하세요.",
                "INSUFFICIENT_REMAINING",
            ));
        }
    }
    let order = sqlx::query!(
        "INSERT INTO purchase_orders(approval_id,supplier_id,supplier,created_by)
         VALUES($1,$2,$3,$4) RETURNING id,number",
        source.id,
        supplier.id,
        format!("{} / {}", supplier.code, supplier.name),
        current.actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "INSERT INTO purchase_order_lines(order_id,approval_id,source_line_id,quantity)
         SELECT $1,$2,(line->>'sourceLineId')::uuid,(line->>'quantity')::int FROM jsonb_array_elements($3::jsonb) AS entries(line)",
        order.id,
        source.id,
        json!(lines)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(PurchaseOrder {
        id: order.id,
        number: po_number(order.number),
        approval_id: source.id,
    })
}

pub(crate) async fn create(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    input: OrderCommand,
) -> Result<Value, ApiProblem> {
    let approval_id = parse_id(id)?;
    let supplier_id = parse_id(&input.supplier_id)?;
    let payload = input.hash_input(id);
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        CREATE,
        &[Permission::PurchaseOrderCreate],
        |mut tx, actor| async move {
            let source = match approved_source(&mut tx, &actor, approval_id, true).await {
                Ok(s) => s,
                Err(e) => return (tx, Err(e)),
            };
            let actor = &actor;
            command::run(
                tx,
                actor,
                CREATE,
                &input.request_id,
                &payload,
                &["supplier", "lines"],
                |mut tx| async move {
                    let result = insert_order(&mut tx, actor, &source, supplier_id, &input.lines)
                        .await
                        .map(|row| json!(row));
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

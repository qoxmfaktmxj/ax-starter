//! `packages/server/sales/service.ts`. 판매 문서는 원천 문서 행 잠금 안에서 잔량을 다시 계산한다.
use crate::{
    access::{SalesOrganization, permitted_org, select_org},
    dto::{FulfillLine, QuoteLine, ReturnQuery, SalesAction, SalesCommand, SalesQuery},
    returns::{self, Delivery, SalesReturnWorkspace},
};
use ax_auth::policy::permissions_for_role;
use ax_finance::posting::{FinanceSource, PostingDetails, post_finance_source};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{self, Tx, db_error},
    money::Money,
    rules::{DocumentKind, document_number},
    time::business_date,
    validate::parse_id,
    write,
};
use ax_ops::manufacturing::{SalesIssueLine, post_sales_issue};
use ax_rules::{
    attendance::{format_instant, unix_ms},
    sales::{SalesLine, SalesLineQty, remaining_sales_lines},
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

pub(crate) fn missing() -> ApiProblem {
    ApiProblem::not_found("판매 문서 또는 기준정보를 찾을 수 없습니다.")
}

fn version_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "VERSION_CONFLICT")
}

pub(crate) fn kind_of(kind: &str) -> Result<DocumentKind, ApiProblem> {
    Ok(match kind {
        "opportunity" => DocumentKind::SalesOpportunity,
        "quotation" => DocumentKind::SalesQuotation,
        "order" => DocumentKind::SalesOrder,
        "delivery" => DocumentKind::SalesDelivery,
        "invoice" => DocumentKind::SalesInvoice,
        _ => return Err(ApiProblem::internal()),
    })
}

pub(crate) fn number_of(kind: &str, number: i64) -> Result<String, ApiProblem> {
    Ok(document_number(kind_of(kind)?, number))
}

pub(crate) async fn read_tx(pool: &PgPool, read_only: bool) -> Result<Tx, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let statement = if read_only {
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"
    } else {
        "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"
    };
    sqlx::query(statement)
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    Ok(tx)
}

// ---------- 조회 ----------

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesCustomer {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesEmployee {
    id: Uuid,
    name: String,
    employee_no: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesItem {
    id: Uuid,
    code: String,
    name: String,
    unit: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesWarehouse {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesPipeline {
    #[schema(format = Uuid)]
    owner_id: String,
    owner: String,
    #[schema(pattern = "^(OPEN|LOST|QUOTED)$")]
    stage: String,
    loss_reason: String,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesDocument {
    id: Uuid,
    number: String,
    #[schema(pattern = "^(opportunity|quotation|order|delivery|invoice)$")]
    kind: String,
    customer_id: Uuid,
    customer_name: String,
    title: String,
    lines: Vec<SalesLine>,
    total: String,
    #[schema(required = true)]
    warehouse_id: Option<Uuid>,
    #[schema(format = DateTime)]
    created_at: String,
    #[schema(required = true)]
    source_number: Option<String>,
    #[schema(required = true)]
    next_number: Option<String>,
    next_numbers: Vec<String>,
    remaining_lines: Vec<SalesLine>,
    #[schema(required = true)]
    pipeline: Option<SalesPipeline>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SalesWorkspace {
    #[schema(required = true, format = Uuid)]
    org_id: Option<String>,
    organizations: Vec<SalesOrganization>,
    customers: Vec<SalesCustomer>,
    employees: Vec<SalesEmployee>,
    items: Vec<SalesItem>,
    warehouses: Vec<SalesWarehouse>,
    documents: Vec<SalesDocument>,
    has_next: bool,
}

pub(crate) struct ReturnedQty {
    pub delivery_id: Uuid,
    pub item_id: Uuid,
    pub quantity: String,
}

/// returns.ts:31-53 `unbilledReturns`.
pub(crate) async fn unbilled_returns(
    tx: &mut Tx,
    org_id: Uuid,
    delivery_ids: &[Uuid],
) -> Result<Vec<ReturnedQty>, ApiProblem> {
    sqlx::query_as!(
        ReturnedQty,
        r#"SELECT r.delivery_id,l.item_id,l.quantity::text AS "quantity!"
           FROM sales_return_lines l JOIN sales_returns r ON r.id=l.return_id
           WHERE r.org_id=$1 AND r.delivery_id=ANY($2) AND l.invoice_id IS NULL"#,
        org_id,
        delivery_ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

fn returned_qty(rows: &[ReturnedQty], delivery: Uuid) -> Vec<SalesLineQty> {
    rows.iter()
        .filter(|r| r.delivery_id == delivery)
        .map(|r| SalesLineQty {
            item_id: r.item_id.to_string(),
            quantity: r.quantity.clone(),
        })
        .collect()
}

pub(crate) fn iso(at: OffsetDateTime) -> String {
    format_instant(unix_ms(at))
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<SalesWorkspace, ApiProblem> {
    let mut tx = read_tx(pool, false).await?;
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &current, Permission::SalesManage)?;
    let query = SalesQuery::parse(query)?;
    let selection =
        select_org(&mut tx, session, &current, query.org_id.as_deref(), missing).await?;
    let Some(raw_org) = selection.org_id else {
        return Ok(SalesWorkspace {
            org_id: None,
            organizations: selection.organizations,
            customers: vec![],
            employees: vec![],
            items: vec![],
            warehouses: vec![],
            documents: vec![],
            has_next: false,
        });
    };
    let org_id = parse_id(&raw_org)?;
    let filter = query.opportunity;
    let rows = sqlx::query!(
        r#"SELECT d.id,d.number,d.kind,d.customer_id,d.customer_name,d.title,
             d.lines AS "lines: Json<Vec<SalesLine>>",d.total::text AS "total!",d.warehouse_id,d.created_at,
             p.kind AS "source_kind?",p.number AS "source_number?",n.kind AS "next_kind?",
             o.owner_id AS "owner_id?",o.stage AS "stage?",o.loss_reason AS "loss_reason?",
             o.row_version AS "row_version?",e.name AS "owner?"
           FROM sales_documents d
           LEFT JOIN sales_documents p ON p.id=d.source_id
           LEFT JOIN sales_documents n ON n.source_id=d.id AND n.kind='quotation'
           LEFT JOIN sales_opportunities o ON o.document_id=d.id
           LEFT JOIN employees e ON e.id=o.owner_id
           WHERE d.org_id=$1
             AND ($2::text IS NULL OR d.kind='opportunity')
             AND ($2::text IS DISTINCT FROM 'QUOTED' OR n.kind='quotation')
             AND (coalesce($2::text,'') NOT IN ('OPEN','LOST') OR (o.stage=$2::text AND n.id IS NULL))
           ORDER BY d.number DESC LIMIT 31 OFFSET $3"#,
        org_id,
        filter,
        (query.page - 1) * 30
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = rows.len() > 30;
    let rows: Vec<_> = rows.into_iter().take(30).collect();
    let deliveries: Vec<Uuid> = rows
        .iter()
        .filter(|r| r.kind == "delivery")
        .map(|r| r.id)
        .collect();
    let returned = unbilled_returns(&mut tx, org_id, &deliveries).await?;
    let ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let children = sqlx::query!(
        r#"SELECT source_id AS "source_id!",kind,number,lines AS "lines: Json<Vec<SalesLineQty>>"
           FROM sales_documents WHERE org_id=$1 AND source_id=ANY($2) ORDER BY number"#,
        org_id,
        &ids
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let employees = sqlx::query_as!(
        SalesEmployee,
        "SELECT id,name,employee_no FROM employees
         WHERE org_id=$1 AND status='ACTIVE' AND deleted_at IS NULL ORDER BY employee_no",
        org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let customers = sqlx::query_as!(
        SalesCustomer,
        "SELECT id,code,name FROM sales_customers WHERE org_id=$1 ORDER BY code",
        org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let items = sqlx::query_as!(
        SalesItem,
        "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 ORDER BY code",
        org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let warehouses = sqlx::query_as!(
        SalesWarehouse,
        "SELECT id,code,name FROM manufacturing_warehouses
         WHERE org_id=$1 AND custody_supplier_id IS NULL ORDER BY code",
        org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut documents = Vec::with_capacity(rows.len());
    for row in rows {
        let next_docs: Vec<_> = children.iter().filter(|c| c.source_id == row.id).collect();
        let next_numbers = next_docs
            .iter()
            .map(|c| number_of(&c.kind, c.number))
            .collect::<Result<Vec<_>, _>>()?;
        let downstream = match row.kind.as_str() {
            "order" => Some("delivery"),
            "delivery" => Some("invoice"),
            _ => None,
        };
        let remaining_lines = match downstream {
            Some(kind) => {
                let mut used: Vec<Vec<SalesLineQty>> = next_docs
                    .iter()
                    .filter(|c| c.kind == kind)
                    .map(|c| c.lines.0.clone())
                    .collect();
                used.push(returned_qty(&returned, row.id));
                remaining_sales_lines(&row.lines.0, &used)
            }
            None => vec![],
        };
        let pipeline = match (
            row.owner_id,
            row.owner,
            row.stage,
            row.loss_reason,
            row.row_version,
        ) {
            (Some(owner_id), Some(owner), Some(stage), Some(loss_reason), Some(row_version)) => {
                Some(SalesPipeline {
                    owner_id: owner_id.to_string(),
                    owner,
                    stage: if row.next_kind.as_deref() == Some("quotation") {
                        "QUOTED".to_owned()
                    } else {
                        stage
                    },
                    loss_reason,
                    row_version,
                })
            }
            _ => None,
        };
        let source_number = match (row.source_kind, row.source_number) {
            (Some(ref kind), Some(number)) => Some(number_of(kind, number)?),
            _ => None,
        };
        documents.push(SalesDocument {
            id: row.id,
            number: number_of(&row.kind, row.number)?,
            kind: row.kind,
            customer_id: row.customer_id,
            customer_name: row.customer_name,
            title: row.title,
            lines: row.lines.0,
            total: row.total,
            warehouse_id: row.warehouse_id,
            created_at: iso(row.created_at),
            source_number,
            next_number: next_numbers.first().cloned(),
            next_numbers,
            remaining_lines,
            pipeline,
        });
    }
    Ok(SalesWorkspace {
        org_id: Some(raw_org),
        organizations: selection.organizations,
        customers,
        employees,
        items,
        warehouses,
        documents,
        has_next,
    })
}

pub(crate) async fn return_workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<SalesReturnWorkspace, ApiProblem> {
    let query = ReturnQuery::parse(query)?;
    let mut tx = read_tx(pool, false).await?;
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &current, Permission::SalesManage)?;
    if !permitted_org(session, &current, &query.org_id) {
        return Err(missing());
    }
    let delivery = Delivery::find(
        &mut tx,
        parse_id(&query.org_id)?,
        parse_id(&query.delivery_id)?,
        "delivery",
        false,
    )
    .await?
    .ok_or_else(missing)?;
    returns::workspace(&mut tx, &delivery).await
}

// ---------- 명령 ----------

fn changed_fields(action: &SalesAction) -> &'static [&'static str] {
    match action {
        SalesAction::Customer { .. } => &["code", "name"],
        SalesAction::OpportunityUpdate { .. } => &["ownerId", "stage", "lossReason", "rowVersion"],
        SalesAction::Opportunity { .. } => &["kind", "customerId", "title", "ownerId", "stage"],
        SalesAction::Return(_) => &[
            "deliveryId",
            "warehouseId",
            "lines",
            "lotAllocations",
            "reason",
            "stockEntryId",
        ],
        _ => &[
            "kind",
            "customerId",
            "sourceId",
            "lines",
            "total",
            "warehouseId",
        ],
    }
}

pub(crate) async fn apply_command(
    pool: &PgPool,
    session: &Actor,
    input: SalesCommand,
) -> Result<Value, ApiProblem> {
    let operation = format!("sales.{}", input.name());
    let op = operation.as_str();
    let payload = input.hash_input();
    let input = &input;
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        op,
        &[],
        |mut tx, actor| async move {
            if let Err(e) = write::require_grant(session, &actor, Permission::SalesManage) {
                return (tx, Err(e));
            }
            if !permitted_org(session, &actor, &input.org_id) {
                return (tx, Err(missing()));
            }
            let org = match org_exists(&mut tx, &input.org_id).await {
                Ok(id) => id,
                Err(e) => return (tx, Err(e)),
            };
            let actor = &actor;
            command::run(
                tx,
                actor,
                op,
                &input.request_id,
                &payload,
                changed_fields(&input.action),
                |mut tx| async move {
                    let result = apply(&mut tx, actor, org, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn org_exists(tx: &mut Tx, raw: &str) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", parse_id(raw)?)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)
}

async fn require_owner(tx: &mut Tx, org: Uuid, owner: &str) -> Result<(), ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM employees
         WHERE org_id=$1 AND status='ACTIVE' AND deleted_at IS NULL AND id=$2 FOR SHARE",
        org,
        parse_id(owner)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .map(|_| ())
    .ok_or_else(missing)
}

fn result(id: Uuid, number: String) -> Value {
    json!({"id":id,"number":number})
}

fn line_total(lines: &[SalesLine]) -> Result<i128, ApiProblem> {
    let mut sum = 0_i128;
    for line in lines {
        let quantity: i128 = line.quantity.parse().map_err(|_| ApiProblem::internal())?;
        let price: i128 = line
            .unit_price
            .parse()
            .map_err(|_| ApiProblem::internal())?;
        sum = quantity
            .checked_mul(price)
            .and_then(|n| sum.checked_add(n))
            .ok_or_else(ApiProblem::internal)?;
    }
    Ok(sum)
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    org: Uuid,
    input: &SalesCommand,
) -> Result<Value, ApiProblem> {
    let source_id = match &input.action {
        SalesAction::Customer { code, name } => {
            let row = sqlx::query!(
                "INSERT INTO sales_customers(org_id,code,name,created_by) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (org_id,code) DO NOTHING RETURNING id,code",
                org,
                code,
                name,
                actor.actor_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| version_conflict("이미 등록된 거래처 코드입니다."))?;
            return Ok(result(row.id, row.code));
        }
        SalesAction::Opportunity {
            customer_id,
            owner_id,
            title,
        } => {
            require_owner(tx, org, owner_id).await?;
            let customer = sqlx::query!(
                "SELECT id,name FROM sales_customers WHERE org_id=$1 AND id=$2",
                org,
                parse_id(customer_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(missing)?;
            let doc = sqlx::query!(
                "INSERT INTO sales_documents(org_id,created_by,kind,customer_id,customer_name,title,lines,total)
                 VALUES ($1,$2,'opportunity',$3,$4,$5,'[]'::jsonb,0) RETURNING id,number",
                org,
                actor.actor_id,
                customer.id,
                customer.name,
                title
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            sqlx::query!(
                "INSERT INTO sales_opportunities(document_id,owner_id) VALUES ($1,$2)",
                doc.id,
                parse_id(owner_id)?
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            return Ok(result(doc.id, number_of("opportunity", doc.number)?));
        }
        SalesAction::OpportunityUpdate { source_id, .. }
        | SalesAction::Quotation { source_id, .. }
        | SalesAction::Order { source_id }
        | SalesAction::Delivery { source_id, .. }
        | SalesAction::Invoice { source_id, .. } => source_id,
        SalesAction::Return(cmd) => &cmd.source_id,
    };
    let from = match &input.action {
        SalesAction::OpportunityUpdate { .. } | SalesAction::Quotation { .. } => "opportunity",
        SalesAction::Order { .. } => "quotation",
        SalesAction::Delivery { .. } => "order",
        _ => "delivery",
    };
    let source = Delivery::find(tx, org, parse_id(source_id)?, from, true)
        .await?
        .ok_or_else(missing)?;
    if let SalesAction::Return(cmd) = &input.action {
        return returns::post(tx, actor, &source, cmd).await;
    }
    if matches!(
        input.action,
        SalesAction::OpportunityUpdate { .. } | SalesAction::Quotation { .. }
    ) {
        let pipeline = sqlx::query!(
            "SELECT stage,row_version FROM sales_opportunities WHERE document_id=$1",
            source.id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)?;
        if pipeline.stage == "LOST" {
            return Err(version_conflict("실주한 영업 기회입니다."));
        }
        if let SalesAction::OpportunityUpdate {
            owner_id,
            row_version,
            stage,
            loss_reason,
            ..
        } = &input.action
        {
            let quote = sqlx::query_scalar!(
                "SELECT id FROM sales_documents WHERE source_id=$1 LIMIT 1",
                source.id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            if quote.is_some() || i64::from(pipeline.row_version) != *row_version {
                return Err(version_conflict(
                    "영업 기회 상태가 변경됐습니다. 다시 조회하세요.",
                ));
            }
            require_owner(tx, org, owner_id).await?;
            sqlx::query!(
                "UPDATE sales_opportunities SET owner_id=$2,stage=$3,loss_reason=$4,row_version=$5
                 WHERE document_id=$1",
                source.id,
                parse_id(owner_id)?,
                stage,
                loss_reason,
                ax_kernel::version::next(pipeline.row_version)?
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            return Ok(result(source.id, number_of(&source.kind, source.number)?));
        }
    }
    let mut lines = source.lines.0.clone();
    let mut total = source.total.clone();
    match &input.action {
        SalesAction::Quotation { lines: quoted, .. } => {
            lines = quote_lines(tx, org, quoted).await?;
            let sum = line_total(&lines)?.to_string();
            if sum.len() > 16 {
                return Err(ApiProblem::invalid(
                    "견적 공급가액은 16자리 이하의 원 단위 정수여야 합니다.",
                ));
            }
            total = sum;
        }
        SalesAction::Delivery {
            lines: selected, ..
        }
        | SalesAction::Invoice {
            lines: selected, ..
        } => {
            let kind = input.name();
            let mut used: Vec<Vec<SalesLineQty>> = sqlx::query_scalar!(
                r#"SELECT lines AS "lines: Json<Vec<SalesLineQty>>" FROM sales_documents
                   WHERE org_id=$1 AND source_id=$2 AND kind=$3"#,
                org,
                source.id,
                kind
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .into_iter()
            .map(|l| l.0)
            .collect();
            if kind == "invoice" {
                let returned = unbilled_returns(tx, org, &[source.id]).await?;
                used.push(returned_qty(&returned, source.id));
            }
            let remaining = remaining_sales_lines(&source.lines, &used);
            lines = match selected {
                Some(selected) => fulfill(&remaining, selected)?,
                None => remaining,
            };
            if lines.is_empty() {
                return Err(version_conflict("처리할 잔여 수량이 없습니다."));
            }
            total = line_total(&lines)?.to_string();
        }
        _ => {}
    }
    let warehouse_id = match &input.action {
        SalesAction::Delivery { warehouse_id, .. } => Some(parse_id(warehouse_id)?),
        _ => source.warehouse_id,
    };
    let kind = input.name();
    let doc = sqlx::query!(
        "INSERT INTO sales_documents(org_id,created_by,kind,source_id,customer_id,customer_name,title,lines,total,warehouse_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric,$10)
         ON CONFLICT DO NOTHING RETURNING id,number,created_at",
        org,
        actor.actor_id,
        kind,
        source.id,
        source.customer_id,
        source.customer_name,
        source.title,
        Json(&lines) as _,
        total,
        warehouse_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| version_conflict("이 문서는 이미 다음 단계로 전환됐습니다."))?;
    let number = number_of(kind, doc.number)?;
    match &input.action {
        SalesAction::Delivery {
            warehouse_id,
            lot_allocations,
            ..
        } => {
            let issue: Vec<SalesIssueLine> = lines
                .iter()
                .map(|l| SalesIssueLine {
                    code: l.code.clone(),
                    unit: l.unit.clone(),
                    quantity: l.quantity.clone(),
                })
                .collect();
            post_sales_issue(
                tx,
                actor,
                org,
                doc.id,
                parse_id(warehouse_id)?,
                &issue,
                lot_allocations.as_deref(),
            )
            .await?;
        }
        SalesAction::Invoice { .. } => {
            let amount: Money = total.parse().map_err(|_| ApiProblem::internal())?;
            post_finance_source(
                tx,
                actor,
                FinanceSource::SalesInvoice {
                    details: PostingDetails {
                        id: doc.id,
                        posting_date: business_date(doc.created_at),
                        description: number.clone(),
                    },
                    amount,
                    party_id: source.customer_id,
                    party_name: source.customer_name.clone(),
                    reference: number.clone(),
                },
            )
            .await?;
        }
        _ => {}
    }
    Ok(result(doc.id, number))
}

/// service.ts:440-468. 품목 ID는 요청 원문 그대로 비교하고 저장한다.
async fn quote_lines(
    tx: &mut Tx,
    org: Uuid,
    quoted: &[QuoteLine],
) -> Result<Vec<SalesLine>, ApiProblem> {
    let ids = quoted
        .iter()
        .map(|l| parse_id(&l.item_id))
        .collect::<Result<Vec<_>, _>>()?;
    let items = sqlx::query!(
        "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 AND id=ANY($2)",
        org,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    quoted
        .iter()
        .map(|line| {
            let item = items
                .iter()
                .find(|i| i.id.to_string() == line.item_id)
                .ok_or_else(missing)?;
            Ok(SalesLine {
                item_id: line.item_id.clone(),
                code: item.code.clone(),
                name: item.name.clone(),
                unit: item.unit.clone(),
                quantity: line.quantity.clone(),
                unit_price: line.unit_price.clone(),
            })
        })
        .collect()
}

fn fulfill(
    remaining: &[SalesLine],
    selected: &[FulfillLine],
) -> Result<Vec<SalesLine>, ApiProblem> {
    selected
        .iter()
        .map(|selection| {
            let exceeded = || {
                version_conflict(
                    "요청 수량이 원천 문서의 미처리 수량을 초과했습니다. 다시 조회하세요.",
                )
            };
            let line = remaining
                .iter()
                .find(|row| row.item_id == selection.item_id)
                .ok_or_else(exceeded)?;
            if greater(&selection.quantity, &line.quantity) {
                return Err(exceeded());
            }
            Ok(SalesLine {
                quantity: selection.quantity.clone(),
                ..line.clone()
            })
        })
        .collect()
}

/// 앞자리 0이 없는 정수 문자열의 크기 비교(BigInt와 같다).
fn greater(a: &str, b: &str) -> bool {
    a.len() > b.len() || (a.len() == b.len() && a > b)
}

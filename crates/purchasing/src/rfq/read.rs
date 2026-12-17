use super::dto::*;
use crate::{
    number::po_number,
    order_scope,
    orders::{PurchaseOrderSummary, PurchaseSupplier},
    service::not_found,
};
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{self, Tx, db_error},
    rules::{DocumentKind, document_number},
    time::app_today,
    validate::parse_id,
    write,
};
use ax_rules::{
    attendance::{format_instant, unix_ms},
    purchasing_rfq::{Quote, QuoteComparison, RfqLine, RfqQuoteLine, compare_quotes},
};
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use uuid::Uuid;

async fn begin(pool: &PgPool, session: &Actor) -> Result<(Tx, Actor), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    write::require_grant(session, &actor, Permission::PurchaseOrderCreate)?;
    Ok((tx, actor))
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    page: u32,
) -> Result<RfqWorkspace, ApiProblem> {
    let (mut tx, actor) = begin(pool, session).await?;
    let scope = order_scope(&actor)?;
    let raw = sqlx::query!(
        r#"SELECT r.id,r.number,r.status,r.created_at,a.receipt,a.title,a.organization,o.number AS "order_number?",
               (SELECT count(*)::int FROM purchase_rfq_suppliers s WHERE s.rfq_id=r.id) AS "suppliers!",
               (SELECT count(*)::int FROM purchase_rfq_quotes q WHERE q.rfq_id=r.id) AS "quotes!"
           FROM purchase_rfqs r JOIN approval_requests a ON a.id=r.approval_id
           LEFT JOIN purchase_orders o ON o.id=r.order_id
           WHERE $1::uuid IS NULL OR a.org_id=$1 ORDER BY r.number DESC LIMIT 21 OFFSET $2"#,
        scope,
        i64::from(page - 1) * 20
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = raw.len() > 20;
    let rows = raw
        .into_iter()
        .take(20)
        .map(|r| RfqSummary {
            id: r.id,
            number: document_number(DocumentKind::PurchaseRfq, r.number),
            receipt: document_number(DocumentKind::ApprovalReceipt, r.receipt),
            title: r.title,
            organization: r.organization,
            status: r.status,
            suppliers: r.suppliers,
            quotes: r.quotes,
            created_at: format_instant(unix_ms(r.created_at)),
            order_number: r.order_number.map(po_number),
        })
        .collect();
    let requests = sqlx::query!(
        "SELECT id,receipt,title,organization FROM approval_requests WHERE kind='purchase' AND status='APPROVED'
         AND ($1::uuid IS NULL OR org_id=$1) ORDER BY submitted_at DESC,id DESC LIMIT 50",
        scope
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .map(|r| PurchaseOrderSummary {
        id: r.id,
        receipt: document_number(DocumentKind::ApprovalReceipt, r.receipt),
        title: r.title,
        organization: r.organization,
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
    Ok(RfqWorkspace {
        rows,
        has_next,
        requests,
        suppliers,
    })
}

pub(super) struct Header {
    pub id: Uuid,
    pub approval_id: Uuid,
    pub lines: Json<Vec<RfqLine>>,
    pub status: String,
    pub row_version: i32,
    pub selected_quote_id: Option<Uuid>,
    pub selection_reason: Option<String>,
    order_id: Option<Uuid>,
    number: i64,
    receipt: i64,
    title: String,
    organization: String,
    created_at: OffsetDateTime,
}

pub(super) async fn scoped(
    tx: &mut Tx,
    actor: &Actor,
    id: Uuid,
    lock: bool,
) -> Result<Header, ApiProblem> {
    let scope = order_scope(actor)?;
    let row = if lock {
        sqlx::query_as!(
            Header,
            r#"SELECT r.id,r.approval_id,r.lines AS "lines: Json<Vec<RfqLine>>",r.status,r.row_version,
                 r.selected_quote_id,r.selection_reason,r.order_id,r.number,r.created_at,a.receipt,a.title,a.organization
               FROM purchase_rfqs r JOIN approval_requests a ON a.id=r.approval_id
               WHERE r.id=$1 AND ($2::uuid IS NULL OR a.org_id=$2) FOR UPDATE OF r"#,
            id,
            scope
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Header,
            r#"SELECT r.id,r.approval_id,r.lines AS "lines: Json<Vec<RfqLine>>",r.status,r.row_version,
                 r.selected_quote_id,r.selection_reason,r.order_id,r.number,r.created_at,a.receipt,a.title,a.organization
               FROM purchase_rfqs r JOIN approval_requests a ON a.id=r.approval_id
               WHERE r.id=$1 AND ($2::uuid IS NULL OR a.org_id=$2)"#,
            id,
            scope
        )
        .fetch_optional(&mut **tx)
        .await
    };
    row.map_err(|e| db_error(&e))?.ok_or_else(not_found)
}

pub(super) struct SupplierQuote {
    id: Uuid,
    supplier_id: Uuid,
    valid_until: String,
    recorded_at: OffsetDateTime,
    lines: Json<Vec<RfqQuoteLine>>,
}

pub(super) async fn comparison(
    tx: &mut Tx,
    header: &Header,
    today: &str,
) -> Result<(Vec<SupplierQuote>, QuoteComparison), ApiProblem> {
    let rows = sqlx::query_as!(
        SupplierQuote,
        r#"SELECT id,supplier_id,valid_until::text AS "valid_until!",recorded_at,lines AS "lines: Json<Vec<RfqQuoteLine>>"
           FROM purchase_rfq_quotes WHERE rfq_id=$1 ORDER BY recorded_at,id"#,
        header.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let ids = rows.iter().map(|q| q.id.to_string()).collect::<Vec<_>>();
    let quotes = rows
        .iter()
        .zip(&ids)
        .map(|(q, id)| Quote {
            id,
            valid_until: &q.valid_until,
            lines: &q.lines.0,
        })
        .collect::<Vec<_>>();
    let comparison =
        compare_quotes(&header.lines.0, &quotes, today).map_err(|_| ApiProblem::internal())?;
    Ok((rows, comparison))
}

pub(super) async fn detail(
    pool: &PgPool,
    session: &Actor,
    id: &str,
) -> Result<RfqDetail, ApiProblem> {
    let (mut tx, actor) = begin(pool, session).await?;
    let rfq = scoped(&mut tx, &actor, parse_id(id)?, false).await?;
    let today = app_today();
    let items = sqlx::query!(
        "SELECT source_line_id,code,name,unit FROM purchase_lines WHERE approval_id=$1 ORDER BY ordinal",
        rfq.approval_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let invited = sqlx::query_as!(
        PurchaseSupplier,
        "SELECT s.id,s.name,s.code FROM purchase_rfq_suppliers i JOIN purchase_suppliers s ON s.id=i.supplier_id
         WHERE i.rfq_id=$1 ORDER BY s.code",
        rfq.id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (rows, compared) = comparison(&mut tx, &rfq, &today).await?;
    let order = if let Some(order_id) = rfq.order_id {
        sqlx::query!(
            "SELECT id,number FROM purchase_orders WHERE id=$1",
            order_id
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .map(|o| RfqOrder {
            id: o.id,
            number: po_number(o.number),
        })
    } else {
        None
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    let suppliers = invited
        .into_iter()
        .map(|s| RfqSupplier {
            id: s.id,
            code: s.code,
            name: s.name,
            quote_id: rows.iter().find(|r| r.supplier_id == s.id).map(|q| q.id),
        })
        .collect::<Vec<_>>();
    let lines = rfq
        .lines
        .iter()
        .zip(compared.lines)
        .map(|(line, comparison)| {
            let item = items
                .iter()
                .find(|i| i.source_line_id.to_string() == line.source_line_id);
            RfqDetailLine {
                source_line_id: line.source_line_id.clone(),
                quantity: line.quantity,
                code: item.map(|i| i.code.clone()).unwrap_or_default(),
                name: item.map(|i| i.name.clone()).unwrap_or_default(),
                unit: item.map(|i| i.unit.clone()).unwrap_or_default(),
                lowest_quote_ids: comparison.lowest_quote_ids,
            }
        })
        .collect::<Vec<_>>();
    let mut quotes = Vec::with_capacity(rows.len());
    for (row, c) in rows.into_iter().zip(compared.quotes) {
        let supplier = suppliers
            .iter()
            .find(|s| s.id == row.supplier_id)
            .map(|s| format!("{} / {}", s.code, s.name))
            .unwrap_or_default();
        let priced = lines
            .iter()
            .zip(c.amounts)
            .map(|(line, amount)| {
                let quote = row
                    .lines
                    .iter()
                    .find(|r| r.source_line_id == line.source_line_id)
                    .ok_or_else(ApiProblem::internal)?;
                Ok(RfqPricedLine {
                    line: quote.clone(),
                    amount,
                })
            })
            .collect::<Result<Vec<_>, ApiProblem>>()?;
        quotes.push(RfqQuote {
            id: row.id,
            supplier_id: row.supplier_id,
            supplier,
            valid_until: row.valid_until,
            expired: c.expired,
            lowest: c.lowest,
            total: c.total,
            lead_time_days: c.lead_time_days,
            recorded_at: format_instant(unix_ms(row.recorded_at)),
            lines: priced,
        });
    }
    Ok(RfqDetail {
        id: rfq.id,
        number: document_number(DocumentKind::PurchaseRfq, rfq.number),
        status: rfq.status,
        row_version: rfq.row_version,
        receipt: document_number(DocumentKind::ApprovalReceipt, rfq.receipt),
        title: rfq.title,
        organization: rfq.organization,
        created_at: format_instant(unix_ms(rfq.created_at)),
        today,
        lowest_total: compared.lowest_total,
        lines,
        suppliers,
        quotes,
        selected_quote_id: rfq.selected_quote_id,
        selection_reason: rfq.selection_reason,
        order,
    })
}

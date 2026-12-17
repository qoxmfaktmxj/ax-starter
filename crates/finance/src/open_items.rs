//! 매출채권과 매입채무의 청구 금액, 상계액, 수납/지급 잔액.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    http::search_params,
    money::Money,
    validate::Fields,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{PAGE_SIZE, authorize, dto::page, journal::journal_number, won};

pub struct NewOpenItem {
    pub id: Uuid,
    pub side: String,
    pub receipt_id: Option<Uuid>,
    pub party_id: Uuid,
    pub party_name: String,
    pub reference: String,
    pub account_id: Uuid,
    pub amount: Money,
    pub unit_price: Option<Money>,
}

pub async fn insert(tx: &mut Tx, item: NewOpenItem) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!(
        "INSERT INTO finance_open_items (id,side,receipt_id,party_id,party_name,reference,account_id,amount,unit_price)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::text::numeric,$9::text::numeric) RETURNING id",
        item.id,
        item.side,
        item.receipt_id,
        item.party_id,
        item.party_name,
        item.reference,
        item.account_id,
        item.amount.to_string(),
        item.unit_price.map(|value| value.to_string())
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceOpenItem {
    id: Uuid,
    #[schema(pattern = "^(AR|AP)$")]
    side: String,
    reference: String,
    party_name: String,
    amount: String,
    paid: String,
    credited: String,
    row_version: i32,
    #[schema(format=Date)]
    posting_date: String,
    number: String,
    balance: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceOpenItems {
    rows: Vec<FinanceOpenItem>,
    has_next: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceCreditInvoice {
    #[serde(flatten)]
    item: FinanceOpenItem,
    customer_id: Uuid,
}

struct Invoice {
    id: Uuid,
    side: String,
    reference: String,
    party_name: String,
    party_id: Uuid,
    amount: String,
    paid: String,
    credited: String,
    row_version: i32,
    posting_date: String,
    sequence: i64,
}

impl Invoice {
    fn view(self) -> Result<FinanceOpenItem, ApiProblem> {
        let remaining = won(&self.amount)? - won(&self.paid)? - won(&self.credited)?;
        Ok(FinanceOpenItem {
            id: self.id,
            side: self.side,
            reference: self.reference,
            party_name: self.party_name,
            amount: self.amount,
            paid: self.paid,
            credited: self.credited,
            row_version: self.row_version,
            posting_date: self.posting_date,
            number: journal_number(self.sequence),
            balance: remaining.to_string(),
        })
    }
}

pub(crate) async fn sales_invoices(tx: &mut Tx) -> Result<Vec<FinanceCreditInvoice>, ApiProblem> {
    let rows = sqlx::query_as!(
        Invoice,
        r#"SELECT i.id,i.side,i.reference,i.party_name,i.party_id,i.amount::text AS "amount!",
                  i.paid::text AS "paid!",i.credited::text AS "credited!",i.row_version,
                  j.posting_date::text AS "posting_date!",j.sequence
           FROM finance_open_items i JOIN sales_documents s ON s.id=i.id AND s.kind='invoice'
           JOIN finance_journals j ON j.id=i.id
           WHERE i.side='AR' AND i.paid+i.credited<i.amount"#
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|row| {
            Ok(FinanceCreditInvoice {
                customer_id: row.party_id,
                item: row.view()?,
            })
        })
        .collect()
}

pub(crate) async fn list(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceOpenItems, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, false).await?;
    let obj = search_params(query);
    let mut f = Fields::new(&obj);
    let side = obj
        .get("side")
        .and_then(|_| f.one_of("side", &["AR", "AP"]));
    let n = page(&mut f, obj.get("page").and_then(|v| v.as_str()));
    let open_only = obj
        .get("openOnly")
        .and_then(|_| f.one_of("openOnly", &["true", "false"]))
        == Some("true");
    let n = f.finish(|| n)?;
    let rows = sqlx::query_as!(
        Invoice,
        r#"SELECT i.id,i.side,i.reference,i.party_name,i.party_id,i.amount::text AS "amount!",
                  i.paid::text AS "paid!",i.credited::text AS "credited!",i.row_version,
                  j.posting_date::text AS "posting_date!",j.sequence
           FROM finance_open_items i JOIN finance_journals j ON j.id=i.id
           WHERE ($1::text IS NULL OR i.side=$1) AND (NOT $2 OR i.paid+i.credited<i.amount)
           ORDER BY j.posting_date DESC,j.sequence DESC LIMIT $3 OFFSET $4"#,
        side,
        open_only,
        PAGE_SIZE + 1,
        (n - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = rows.len() > PAGE_SIZE as usize;
    let rows = rows
        .into_iter()
        .take(PAGE_SIZE as usize)
        .map(Invoice::view)
        .collect::<Result<Vec<_>, _>>()?;
    Ok(FinanceOpenItems { rows, has_next })
}

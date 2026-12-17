use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    time::{app_today, js_iso_string},
};
use ax_rules::attendance::unix_ms;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{service::not_found, valuation_settings};
use crate::{PAGE_SIZE, authorize, journal::journal_number};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct InventoryValuationSnapshot {
    organizations: Vec<ValuationOrganization>,
    #[schema(required)]
    org_id: Option<Uuid>,
    items: Vec<ValuationItem>,
    warehouses: Vec<ValuationWarehouse>,
    active: bool,
    can_open: bool,
    #[schema(required,format=DateTime)]
    opened_at: Option<String>,
    #[schema(required)]
    opening_journal_id: Option<Uuid>,
    #[schema(required)]
    reference: Option<String>,
    total_amount: String,
    balances: Vec<ValuationBalance>,
    accounts: Vec<ValuationAccount>,
    opening_journals: Vec<ValuationOpeningJournal>,
    entries: Vec<ValuationEntry>,
    has_next: bool,
}

#[derive(Serialize, ToSchema)]
struct ValuationOrganization {
    id: Uuid,
    name: String,
}
#[derive(Serialize, ToSchema)]
struct ValuationItem {
    id: Uuid,
    code: String,
    name: String,
    unit: String,
}
#[derive(Serialize, ToSchema)]
struct ValuationWarehouse {
    id: Uuid,
    code: String,
    name: String,
}
#[derive(Serialize, ToSchema)]
struct ValuationAccount {
    id: Uuid,
    code: String,
    name: String,
    #[serde(rename = "type")]
    account_type: String,
    balance: String,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ValuationOpeningJournal {
    id: Uuid,
    account_id: Uuid,
    #[schema(format=Date)]
    posting_date: String,
    amount: String,
    number: String,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ValuationBalance {
    pub item_id: Uuid,
    pub warehouse_id: Uuid,
    pub quantity: String,
    #[schema(required)]
    amount: Option<String>,
    #[schema(required)]
    unit_cost: Option<String>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ValuationEntry {
    movement_id: Uuid,
    entry_id: Uuid,
    item_id: Uuid,
    warehouse_id: Uuid,
    kind: String,
    quantity: String,
    amount: String,
    #[schema(required)]
    reference: Option<String>,
    #[schema(required)]
    input_unit_cost: Option<String>,
    #[schema(format=DateTime)]
    created_at: String,
    #[schema(required)]
    journal_id: Option<Uuid>,
}

async fn opening_accounts(
    tx: &mut Tx,
    today: &str,
) -> Result<(Vec<ValuationAccount>, Vec<ValuationOpeningJournal>), ApiProblem> {
    let accounts = sqlx::query_as!(
        ValuationAccount,
        r#"SELECT a.id,a.code,a.name,a.type AS account_type,
                  coalesce(sum(l.debit-l.credit) FILTER (WHERE j.posted_at IS NOT NULL AND j.posting_date<=$1::text::date),0)::text AS "balance!"
           FROM finance_accounts a LEFT JOIN finance_ledger_entries l ON l.account_id=a.id
           LEFT JOIN finance_journals j ON j.id=l.journal_id
           WHERE a.active AND NOT a.is_bank AND a.type IN ('ASSET','LIABILITY','EXPENSE')
             AND NOT EXISTS (SELECT 1 FROM inventory_valuation_settings s WHERE a.id IN (
                s.inventory_account_id,s.received_not_billed_account_id,s.cogs_account_id,
                s.adjustment_account_id,s.price_variance_account_id))
           GROUP BY a.id ORDER BY a.code"#,
        today
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let assets: Vec<_> = accounts
        .iter()
        .filter(|a| a.account_type == "ASSET")
        .map(|a| a.id)
        .collect();
    let journals = sqlx::query!(
        r#"SELECT j.id,l.account_id,j.sequence,j.posting_date::text AS "posting_date!",
                  sum(l.debit-l.credit)::text AS "amount!"
           FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
           WHERE l.account_id=ANY($1::uuid[]) AND j.posted_at IS NOT NULL AND j.posting_date<=$2::text::date
           GROUP BY j.id,l.account_id HAVING sum(l.debit-l.credit)>0 ORDER BY j.posting_date DESC,j.sequence DESC"#,
        &assets,
        today
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok((
        accounts,
        journals
            .into_iter()
            .map(|j| ValuationOpeningJournal {
                id: j.id,
                account_id: j.account_id,
                posting_date: j.posting_date,
                amount: j.amount,
                number: journal_number(j.sequence),
            })
            .collect(),
    ))
}

// 중간 나눗셈이 먼저 반올림되지 않도록 정수 몫으로 단가 여섯째 자리까지 반올림한다.
pub(super) async fn stock_balances(
    tx: &mut Tx,
    org: Uuid,
) -> Result<Vec<ValuationBalance>, ApiProblem> {
    sqlx::query_as!(
        ValuationBalance,
        r#"WITH stock AS (
              SELECT m.item_id,m.warehouse_id,sum(m.quantity) AS qty
              FROM stock_movements m JOIN stock_entries e ON e.id=m.entry_id
              WHERE e.org_id=$1 GROUP BY m.item_id,m.warehouse_id HAVING sum(m.quantity)<>0
           )
           SELECT s.item_id AS "item_id!",s.warehouse_id AS "warehouse_id!",s.qty::text AS "quantity!",
                  b.amount::text AS "amount?",
                  trim_scale(sign(s.qty)*div(2000000*b.amount+abs(s.qty),2*abs(s.qty))*0.000001)::text AS "unit_cost?"
           FROM stock s LEFT JOIN inventory_valuation_balances b ON b.org_id=$1
             AND b.item_id=s.item_id AND b.warehouse_id=s.warehouse_id
           ORDER BY s.warehouse_id,s.item_id"#,
        org
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

async fn movements(
    tx: &mut Tx,
    org: Uuid,
    page: i64,
) -> Result<(Vec<ValuationEntry>, bool), ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT v.movement_id,e.id AS entry_id,m.item_id,m.warehouse_id,e.kind,m.quantity::text AS "quantity!",
                  v.amount::text AS "amount!",v.reference,v.input_unit_cost::text AS "input_unit_cost?",e.created_at,v.journal_id
           FROM inventory_valuation_movements v JOIN stock_movements m ON m.id=v.movement_id
           JOIN stock_entries e ON e.id=m.entry_id WHERE v.org_id=$1
           ORDER BY e.created_at DESC,e.id DESC,v.movement_id DESC LIMIT $2 OFFSET $3"#,
        org,
        PAGE_SIZE + 1,
        (page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = rows.len() > PAGE_SIZE as usize;
    let mut entries = Vec::new();
    for r in rows.into_iter().take(PAGE_SIZE as usize) {
        entries.push(ValuationEntry {
            movement_id: r.movement_id,
            entry_id: r.entry_id,
            item_id: r.item_id,
            warehouse_id: r.warehouse_id,
            kind: r.kind,
            quantity: r.quantity,
            amount: r.amount,
            reference: r.reference,
            input_unit_cost: r.input_unit_cost,
            created_at: js_iso_string(unix_ms(r.created_at)).ok_or_else(ApiProblem::internal)?,
            journal_id: r.journal_id,
        });
    }
    Ok((entries, has_next))
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    selection: Option<&str>,
    page: i64,
) -> Result<InventoryValuationSnapshot, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, true).await?;
    let organizations = sqlx::query_as!(
        ValuationOrganization,
        "SELECT id,name FROM organizations ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org_id = if let Some(raw) = selection {
        Some(
            organizations
                .iter()
                .find(|o| o.id.to_string() == raw)
                .ok_or_else(not_found)?
                .id,
        )
    } else {
        organizations.first().map(|o| o.id)
    };
    let mut view = InventoryValuationSnapshot {
        organizations,
        org_id,
        items: vec![],
        warehouses: vec![],
        active: false,
        can_open: false,
        opened_at: None,
        opening_journal_id: None,
        reference: None,
        total_amount: "0".to_owned(),
        balances: vec![],
        accounts: vec![],
        opening_journals: vec![],
        entries: vec![],
        has_next: false,
    };
    if let Some(org) = org_id {
        if let Some(settings) = valuation_settings(&mut tx, org).await? {
            view.active = true;
            view.opened_at =
                Some(js_iso_string(unix_ms(settings.opened_at)).ok_or_else(ApiProblem::internal)?);
            view.opening_journal_id = settings.opening_journal_id;
            view.reference = Some(settings.reference);
            view.total_amount = sqlx::query_scalar!(
                r#"SELECT coalesce(sum(amount),0)::text AS "total!" FROM inventory_valuation_balances WHERE org_id=$1"#,
                org
            )
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            (view.entries, view.has_next) = movements(&mut tx, org, page).await?;
        } else {
            view.can_open = true;
            (view.accounts, view.opening_journals) =
                opening_accounts(&mut tx, &app_today()).await?;
        }
        view.items = sqlx::query_as!(
            ValuationItem,
            "SELECT id,code,name,unit FROM manufacturing_items WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.warehouses = sqlx::query_as!(
            ValuationWarehouse,
            "SELECT id,code,name FROM manufacturing_warehouses WHERE org_id=$1 ORDER BY code",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.balances = stock_balances(&mut tx, org).await?;
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(view)
}

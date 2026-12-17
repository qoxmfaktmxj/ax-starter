use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    validate::parse_id,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    PAGE_SIZE, authorize,
    dto::ReportFilter,
    journal::journal_number,
    statements::{FinanceStatements, FinanceTrialRow, finance_statements},
    won,
};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceLedgerLine {
    id: Uuid,
    account_id: Uuid,
    debit: String,
    credit: String,
    account_code: String,
    account_name: String,
    #[schema(format=Date)]
    posting_date: String,
    description: String,
    number: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceTrialAmounts {
    opening_debit: String,
    opening_credit: String,
    debit: String,
    credit: String,
    closing_debit: String,
    closing_credit: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceReports {
    ledger: Vec<FinanceLedgerLine>,
    has_next: bool,
    trial: Vec<FinanceTrialRow>,
    totals: FinanceTrialAmounts,
    statements: FinanceStatements,
}

// 계정 필터와 페이지는 원장에만 적용하고 시산표는 모든 계정을 집계한다.
async fn trial_balance(
    tx: &mut Tx,
    filter: &ReportFilter,
) -> Result<(Vec<FinanceTrialRow>, FinanceTrialAmounts), ApiProblem> {
    let balances = sqlx::query!(
        r#"SELECT a.id,a.code,a.name,a.type AS account_type,
                  coalesce(sum(l.debit-l.credit) FILTER (WHERE j.posting_date<$1::text::date),0)::text AS "opening!",
                  coalesce(sum(l.debit) FILTER (WHERE j.posting_date>=$1::text::date),0)::text AS "debit!",
                  coalesce(sum(l.credit) FILTER (WHERE j.posting_date>=$1::text::date),0)::text AS "credit!"
           FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
           JOIN finance_accounts a ON a.id=l.account_id
           WHERE j.posted_at IS NOT NULL AND j.posting_date<=$2::text::date
           GROUP BY a.id ORDER BY a.code"#,
        filter.from,
        filter.to
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut trial = Vec::new();
    let mut sums = [0i128; 6];
    for b in balances {
        let opening = won(&b.opening)?;
        let debit = won(&b.debit)?;
        let credit = won(&b.credit)?;
        let closing = opening + debit - credit;
        let amounts = [
            opening.max(0),
            (-opening).max(0),
            debit,
            credit,
            closing.max(0),
            (-closing).max(0),
        ];
        for (total, value) in sums.iter_mut().zip(amounts) {
            *total += value;
        }
        let [
            opening_debit,
            opening_credit,
            debit,
            credit,
            closing_debit,
            closing_credit,
        ] = amounts.map(|v| v.to_string());
        trial.push(FinanceTrialRow {
            id: b.id.to_string(),
            code: b.code,
            name: b.name,
            account_type: b.account_type,
            opening_debit,
            opening_credit,
            debit,
            credit,
            closing_debit,
            closing_credit,
        });
    }
    let [
        opening_debit,
        opening_credit,
        debit,
        credit,
        closing_debit,
        closing_credit,
    ] = sums.map(|v| v.to_string());
    Ok((
        trial,
        FinanceTrialAmounts {
            opening_debit,
            opening_credit,
            debit,
            credit,
            closing_debit,
            closing_credit,
        },
    ))
}

pub(crate) async fn reports(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceReports, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, true).await?;
    let filter = ReportFilter::parse(query)?;
    let account_id = filter.account_id.as_deref().map(parse_id).transpose()?;
    let rows = sqlx::query!(
        r#"SELECT l.id,l.account_id,l.debit::text AS "debit!",l.credit::text AS "credit!",
                  a.code AS account_code,a.name AS account_name,j.sequence,j.posting_date::text AS "posting_date!",j.description
           FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
           JOIN finance_accounts a ON a.id=l.account_id
           WHERE j.posted_at IS NOT NULL AND j.posting_date BETWEEN $1::text::date AND $2::text::date
             AND ($3::uuid IS NULL OR l.account_id=$3)
           ORDER BY j.posting_date,j.sequence,l.ordinal LIMIT $4 OFFSET $5"#,
        filter.from,
        filter.to,
        account_id,
        PAGE_SIZE + 1,
        (filter.page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (trial, totals) = trial_balance(&mut tx, &filter).await?;
    let statements = finance_statements(&trial)?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = rows.len() > PAGE_SIZE as usize;
    let ledger = rows
        .into_iter()
        .take(PAGE_SIZE as usize)
        .map(|r| FinanceLedgerLine {
            id: r.id,
            account_id: r.account_id,
            debit: r.debit,
            credit: r.credit,
            account_code: r.account_code,
            account_name: r.account_name,
            posting_date: r.posting_date,
            description: r.description,
            number: journal_number(r.sequence),
        })
        .collect();
    Ok(FinanceReports {
        ledger,
        has_next,
        trial,
        totals,
        statements,
    })
}

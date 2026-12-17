//! 판매 반품의 청구 가능 수량, 고객 크레딧 발행, 청구 배부 및 환불.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    time::{business_date, iso_date},
    validate::parse_id,
    version,
};
use ax_rules::attendance::parse_date;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use std::collections::HashMap;
use time::{Date, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    accounts::{self, RECEIVABLE_CODE},
    authorize,
    dto::FinanceJournalPost,
    journal::journal_number,
    ledger_command::{FinanceAllocateCredit, FinanceIssueCredit, FinanceRefundCredit},
    open_items::{self, FinanceCreditInvoice},
    posting::{assert_posting_open, create_posted_journal},
    settlements::{details, pair},
    won,
};

fn missing() -> ApiProblem {
    ApiProblem::not_found("판매 반품 크레딧 또는 원천을 찾을 수 없습니다.")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sold {
    item_id: String,
    quantity: String,
    unit_price: String,
    code: String,
    name: String,
}

struct Source {
    id: Uuid,
    item_id: Uuid,
    quantity: String,
    delivery_id: Uuid,
    return_sequence: i64,
    returned: OffsetDateTime,
    invoice_id: Uuid,
    lines: Json<Vec<Sold>>,
    customer: String,
    control: Uuid,
    reference: String,
    invoice_date: Date,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceCreditSource {
    id: Uuid,
    return_number: String,
    invoice_id: Uuid,
    invoice_number: String,
    customer: String,
    item_code: String,
    item_name: String,
    remaining_quantity: String,
    unit_price: String,
    #[schema(format=Date)]
    earliest_date: String,
}

async fn sources(tx: &mut Tx, line: Option<Uuid>) -> Result<Vec<Source>, ApiProblem> {
    sqlx::query_as!(
        Source,
        r#"SELECT l.id,l.item_id,l.quantity::text AS "quantity!",r.delivery_id,r.number AS return_sequence,
                  r.created_at AS returned,s.id AS invoice_id,s.lines AS "lines: Json<Vec<Sold>>",
                  s.customer_name AS customer,i.account_id AS control,i.reference,j.posting_date AS invoice_date
           FROM sales_return_lines l JOIN sales_returns r ON r.id=l.return_id
           JOIN sales_documents s ON s.id=l.invoice_id AND s.org_id=r.org_id AND s.source_id=r.delivery_id AND s.kind='invoice'
           JOIN finance_open_items i ON i.id=s.id AND i.side='AR' AND i.party_id=s.customer_id
           JOIN finance_journals j ON j.id=s.id
           WHERE $1::uuid IS NULL OR l.id=$1 ORDER BY r.number DESC,l.id"#,
        line
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Default)]
struct Issued {
    by_line: HashMap<Uuid, i128>,
    by_item: HashMap<(Uuid, Uuid), i128>,
}

async fn issued(tx: &mut Tx, invoice: Option<Uuid>) -> Result<Issued, ApiProblem> {
    let records = sqlx::query!(
        r#"SELECT c.return_line_id,c.invoice_id,l.item_id,c.quantity::text AS "quantity!"
           FROM finance_customer_credits c JOIN sales_return_lines l ON l.id=c.return_line_id
           WHERE $1::uuid IS NULL OR c.invoice_id=$1"#,
        invoice
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut totals = Issued::default();
    for r in records {
        let quantity = won(&r.quantity)?;
        *totals.by_line.entry(r.return_line_id).or_default() += quantity;
        *totals.by_item.entry((r.invoice_id, r.item_id)).or_default() += quantity;
    }
    Ok(totals)
}

fn available(source: &Source, issued: &Issued) -> Result<Option<FinanceCreditSource>, ApiProblem> {
    let item = source.item_id.to_string();
    let Some(sold) = source.lines.iter().find(|s| s.item_id == item) else {
        return Ok(None);
    };
    // 수량 열은 소수 6자리다. 소수 부분이 0인 반품만 원청구의 수량과 비교한다.
    let (whole, fraction) = source
        .quantity
        .split_once('.')
        .unwrap_or((&source.quantity, ""));
    if !fraction.bytes().all(|b| b == b'0') {
        return Ok(None);
    }
    let physical = won(whole)? - issued.by_line.get(&source.id).copied().unwrap_or(0);
    let billed = won(&sold.quantity)?
        - issued
            .by_item
            .get(&(source.invoice_id, source.item_id))
            .copied()
            .unwrap_or(0);
    let remaining = physical.min(billed);
    if remaining <= 0 {
        return Ok(None);
    }
    Ok(Some(FinanceCreditSource {
        id: source.id,
        return_number: document_number(DocumentKind::SalesReturn, source.return_sequence),
        invoice_id: source.invoice_id,
        invoice_number: source.reference.clone(),
        customer: source.customer.clone(),
        item_code: sold.code.clone(),
        item_name: sold.name.clone(),
        remaining_quantity: remaining.to_string(),
        unit_price: sold.unit_price.clone(),
        earliest_date: iso_date(business_date(source.returned).max(source.invoice_date)),
    }))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceCreditRow {
    id: Uuid,
    return_line_id: Uuid,
    invoice_id: Uuid,
    quantity: String,
    amount: String,
    allocated: String,
    refunded: String,
    row_version: i32,
    #[schema(format=Date)]
    posting_date: String,
    customer: String,
    customer_id: Uuid,
    invoice_number: String,
    return_number: String,
    number: String,
    balance: String,
}

#[derive(Serialize, ToSchema)]
struct FinanceCreditBank {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceCreditWorkspace {
    sources: Vec<FinanceCreditSource>,
    credits: Vec<FinanceCreditRow>,
    invoices: Vec<FinanceCreditInvoice>,
    banks: Vec<FinanceCreditBank>,
    receivable_total: String,
    credit_total: String,
    net_receivable: String,
    ledger_receivable: String,
    reconciliation_difference: String,
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
) -> Result<FinanceCreditWorkspace, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, true).await?;
    let records = sources(&mut tx, None).await?;
    let totals = issued(&mut tx, None).await?;
    let mut sources = Vec::new();
    for row in records {
        if let Some(option) = available(&row, &totals)? {
            sources.push(option);
        }
    }
    let records = sqlx::query!(
        r#"SELECT c.id,c.return_line_id,c.invoice_id,c.quantity::text AS "quantity!",c.amount::text AS "amount!",
                  c.allocated::text AS "allocated!",c.refunded::text AS "refunded!",c.row_version,
                  j.sequence,j.posting_date,i.party_name,i.party_id,i.reference,r.number AS return_sequence
           FROM finance_customer_credits c JOIN finance_open_items i ON i.id=c.invoice_id
           JOIN finance_journals j ON j.id=c.id JOIN sales_return_lines l ON l.id=c.return_line_id
           JOIN sales_returns r ON r.id=l.return_id ORDER BY j.sequence DESC"#
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut credits = Vec::new();
    let mut credit_total = 0i128;
    for r in records {
        let balance = won(&r.amount)? - won(&r.allocated)? - won(&r.refunded)?;
        credit_total += balance;
        credits.push(FinanceCreditRow {
            id: r.id,
            return_line_id: r.return_line_id,
            invoice_id: r.invoice_id,
            quantity: r.quantity,
            amount: r.amount,
            allocated: r.allocated,
            refunded: r.refunded,
            row_version: r.row_version,
            posting_date: iso_date(r.posting_date),
            customer: r.party_name,
            customer_id: r.party_id,
            invoice_number: r.reference,
            return_number: document_number(DocumentKind::SalesReturn, r.return_sequence),
            number: journal_number(r.sequence),
            balance: balance.to_string(),
        });
    }
    let invoices = open_items::sales_invoices(&mut tx).await?;
    let banks = sqlx::query_as!(
        FinanceCreditBank,
        "SELECT id,code,name FROM finance_accounts WHERE is_bank AND active ORDER BY code"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let receivable_total =
        sqlx::query_scalar!(r#"SELECT coalesce(sum(amount-paid-credited),0)::text AS "total!" FROM finance_open_items WHERE side='AR'"#)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
    let ledger_receivable = sqlx::query_scalar!(
        r#"SELECT coalesce(sum(l.debit-l.credit),0)::text AS "total!"
           FROM finance_ledger_entries l JOIN finance_accounts a ON a.id=l.account_id WHERE a.code=$1"#,
        RECEIVABLE_CODE
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let net = won(&receivable_total)? - credit_total;
    let reconciliation_difference = (won(&ledger_receivable)? - net).to_string();
    Ok(FinanceCreditWorkspace {
        sources,
        credits,
        invoices,
        banks,
        receivable_total,
        credit_total: credit_total.to_string(),
        net_receivable: net.to_string(),
        ledger_receivable,
        reconciliation_difference,
    })
}

pub(crate) async fn issue(tx: &mut Tx, cmd: &FinanceIssueCredit) -> Result<Value, ApiProblem> {
    let source = sources(tx, Some(parse_id(&cmd.return_line_id)?))
        .await?
        .into_iter()
        .next()
        .ok_or_else(missing)?;
    // 배송과 청구 문서를 순서대로 잠근 뒤 같은 품목의 다른 반품까지 다시 합산한다.
    sqlx::query_scalar!(
        "SELECT id FROM sales_documents WHERE id=$1 FOR SHARE",
        source.delivery_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query_scalar!(
        "SELECT id FROM sales_documents WHERE id=$1 FOR UPDATE",
        source.invoice_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let totals = issued(tx, Some(source.invoice_id)).await?;
    let invalid_quantity =
        || ApiProblem::invalid("반품 및 원청구에 남은 수량 이내로 크레딧을 발행하세요.");
    let option = available(&source, &totals)?.ok_or_else(invalid_quantity)?;
    let quantity = won(&cmd.quantity)?;
    if quantity > won(&option.remaining_quantity)? {
        return Err(invalid_quantity());
    }
    if cmd.posting_date < option.earliest_date {
        return Err(ApiProblem::invalid(
            "크레딧 전기일은 반품일과 원청구일 이후로 입력하세요.",
        ));
    }
    let posting = details(&cmd.posting_date, cmd.description.clone())?;
    assert_posting_open(tx, &[posting.posting_date]).await?;
    let revenue = sqlx::query_scalar!(
        "SELECT l.account_id FROM finance_ledger_entries l JOIN finance_accounts a ON a.id=l.account_id
         WHERE l.journal_id=$1 AND a.type='INCOME' AND l.credit>0",
        source.invoice_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let [income] = revenue.as_slice() else {
        return Err(ApiProblem::invalid("원청구의 매출 계정을 확인하세요."));
    };
    let linked = accounts::locked(tx, &[source.control, *income], &[]).await?;
    if linked.len() != 2 || linked.iter().any(|a| !a.active) {
        return Err(ApiProblem::invalid(
            "원청구에 사용한 회계 계정의 사용 상태를 확인하세요.",
        ));
    }
    let amount = (quantity * won(&option.unit_price)?).to_string();
    let posted =
        create_posted_journal(tx, posting, &pair(*income, source.control, &amount)).await?;
    sqlx::query!(
        "INSERT INTO finance_customer_credits(id,return_line_id,invoice_id,quantity,amount)
         VALUES ($1,$2,$3,$4::text::numeric,$5::text::numeric)",
        posted.id,
        source.id,
        source.invoice_id,
        cmd.quantity,
        amount
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":posted.id,"number":posted.number,"amount":amount}))
}

struct Credit {
    id: Uuid,
    row_version: i32,
    org_id: Uuid,
    party_id: Uuid,
    account_id: Uuid,
    posting_date: Date,
    balance: String,
}

async fn lock_credit(
    tx: &mut Tx,
    base: &FinanceJournalPost,
    amount: &str,
    date: Date,
) -> Result<Credit, ApiProblem> {
    let credit = sqlx::query_as!(
        Credit,
        r#"SELECT c.id,c.row_version,s.org_id,i.party_id,i.account_id,j.posting_date,
                  (c.amount-c.allocated-c.refunded)::text AS "balance!"
           FROM finance_customer_credits c JOIN finance_open_items i ON i.id=c.invoice_id
           JOIN finance_journals j ON j.id=c.id JOIN sales_documents s ON s.id=c.invoice_id
           WHERE c.id=$1 FOR UPDATE OF c"#,
        parse_id(&base.id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    version::check(credit.row_version, base.row_version)?;
    if won(amount)? > won(&credit.balance)? {
        return Err(ApiProblem::invalid(
            "남은 고객크레딧 이하의 금액을 입력하세요.",
        ));
    }
    if date < credit.posting_date {
        return Err(ApiProblem::invalid(
            "크레딧 조정일은 발행일과 같거나 이후여야 합니다.",
        ));
    }
    Ok(credit)
}

pub(crate) async fn allocate(
    tx: &mut Tx,
    cmd: &FinanceAllocateCredit,
) -> Result<Value, ApiProblem> {
    let date = parse_date(&cmd.posting_date).ok_or_else(ApiProblem::internal)?;
    let credit = lock_credit(tx, &cmd.base, &cmd.amount, date).await?;
    let target = sqlx::query!(
        r#"SELECT i.id,i.row_version,j.posting_date,(i.amount-i.paid-i.credited)::text AS "balance!"
           FROM finance_open_items i JOIN sales_documents s ON s.id=i.id AND s.org_id=$2 AND s.kind='invoice'
           JOIN finance_journals j ON j.id=i.id
           WHERE i.id=$1 AND i.side='AR' AND i.party_id=$3 AND i.account_id=$4 FOR UPDATE OF i"#,
        parse_id(&cmd.invoice_id)?,
        credit.org_id,
        credit.party_id,
        credit.account_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    version::check(target.row_version, cmd.invoice_row_version)?;
    if date < target.posting_date {
        return Err(ApiProblem::invalid(
            "배부일은 대상 청구일과 같거나 이후여야 합니다.",
        ));
    }
    if won(&cmd.amount)? > won(&target.balance)? {
        return Err(ApiProblem::invalid(
            "대상 청구의 미수 잔액 이하로 배부하세요.",
        ));
    }
    assert_posting_open(tx, &[date]).await?;
    let id = sqlx::query_scalar!(
        "INSERT INTO finance_credit_applications(credit_id,invoice_id,posting_date,amount)
         VALUES ($1,$2,$3,$4::text::numeric) RETURNING id",
        credit.id,
        target.id,
        date,
        cmd.amount
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE finance_open_items SET credited=credited+$2::text::numeric,row_version=$3 WHERE id=$1",
        target.id,
        cmd.amount,
        version::next(target.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE finance_customer_credits SET allocated=allocated+$2::text::numeric,row_version=$3 WHERE id=$1",
        credit.id,
        cmd.amount,
        version::next(credit.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id}))
}

pub(crate) async fn refund(tx: &mut Tx, cmd: &FinanceRefundCredit) -> Result<Value, ApiProblem> {
    let posting = details(&cmd.posting_date, cmd.description.clone())?;
    let credit = lock_credit(tx, &cmd.base, &cmd.amount, posting.posting_date).await?;
    assert_posting_open(tx, &[posting.posting_date]).await?;
    let chart = accounts::locked(
        tx,
        &[parse_id(&cmd.bank_account_id)?, credit.account_id],
        &[],
    )
    .await?;
    let bank = chart
        .iter()
        .find(|a| a.id.to_string() == cmd.bank_account_id && a.is_bank)
        .filter(|_| chart.len() == 2 && chart.iter().all(|a| a.active))
        .ok_or_else(|| {
            ApiProblem::invalid("환불에 사용할 은행 계정과 매출채권 계정의 사용 상태를 확인하세요.")
        })?;
    let posted =
        create_posted_journal(tx, posting, &pair(credit.account_id, bank.id, &cmd.amount)).await?;
    sqlx::query!(
        "INSERT INTO finance_credit_applications(credit_id,refund_journal_id,posting_date,amount)
         VALUES ($1,$2,$3::text::date,$4::text::numeric)",
        credit.id,
        posted.id,
        cmd.posting_date,
        cmd.amount
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    sqlx::query!(
        "UPDATE finance_customer_credits SET refunded=refunded+$2::text::numeric,row_version=$3 WHERE id=$1",
        credit.id,
        cmd.amount,
        version::next(credit.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":posted.id,"number":posted.number}))
}

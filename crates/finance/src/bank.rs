//! 은행 거래와 원장 대사. 기말 차이는 조회 시작일 이전의 미대사분도 포함한다.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    http::search_params,
    time::js_iso_string,
    validate::{Fields, parse_id},
    version,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    PAGE_SIZE, authorize,
    dto::{check_range, date, page},
    journal::journal_number,
    ledger_command::{FinanceBankMatch, FinanceBankSave},
    won,
};

fn unavailable() -> ApiProblem {
    ApiProblem::not_found("은행 거래를 찾을 수 없습니다.")
}

fn linked() -> ApiProblem {
    ApiProblem::conflict(
        "이미 대사한 은행 거래 또는 원장 행입니다.",
        "ALREADY_MATCHED",
    )
}

async fn bank_account(tx: &mut Tx, id: Uuid, require_active: bool) -> Result<(), ApiProblem> {
    let found = if require_active {
        sqlx::query_scalar!(
            "SELECT active FROM finance_accounts WHERE id=$1 AND is_bank FOR SHARE",
            id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_scalar!(
            "SELECT active FROM finance_accounts WHERE id=$1 AND is_bank",
            id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?;
    if found.is_none() || (require_active && found == Some(false)) {
        return Err(ApiProblem::invalid("은행 계정과 사용 상태를 확인하세요."));
    }
    Ok(())
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceBankTransaction {
    id: Uuid,
    account_id: Uuid,
    #[schema(format=Date)]
    transaction_date: String,
    reference: String,
    #[schema(pattern = "^(DEPOSIT|WITHDRAWAL)$")]
    direction: String,
    amount: String,
    #[schema(required)]
    ledger_id: Option<Uuid>,
    #[schema(required)]
    journal_number: Option<String>,
    #[schema(required,format=Date)]
    posting_date: Option<String>,
    #[schema(required,format=DateTime)]
    matched_at: Option<String>,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
struct FinanceBankSummary {
    deposit: String,
    withdrawal: String,
    count: i32,
    net: String,
}

impl FinanceBankSummary {
    fn new(deposit: String, withdrawal: String, count: i32) -> Result<Self, ApiProblem> {
        let net = (won(&deposit)? - won(&withdrawal)?).to_string();
        Ok(Self {
            deposit,
            withdrawal,
            count,
            net,
        })
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceBankWorkspace {
    rows: Vec<FinanceBankTransaction>,
    has_next: bool,
    bank_unmatched: FinanceBankSummary,
    ledger_unmatched: FinanceBankSummary,
    ledger_balance: String,
    difference: String,
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceBankWorkspace, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, true).await?;
    let obj = search_params(query);
    let mut f = Fields::new(&obj);
    let account_id = f.uuid("accountId");
    let from = date(&mut f, "from");
    let to = date(&mut f, "to");
    let n = page(&mut f, obj.get("page").and_then(Value::as_str));
    check_range(&mut f, &from, &to);
    let (account_id, from, to, n) = f.finish(|| Some((account_id?, from?, to?, n?)))?;
    let id = parse_id(&account_id)?;
    bank_account(&mut tx, id, false).await?;
    let entries = sqlx::query!(
        r#"SELECT b.id,b.account_id,b.transaction_date::text AS "transaction_date!",b.reference,b.direction,
                  b.amount::text AS "amount!",b.ledger_id,b.row_version,j.sequence AS "sequence?",
                  j.posting_date::text AS "posting_date?",floor(extract(epoch FROM b.matched_at)*1000)::bigint AS "matched_ms?"
           FROM finance_bank_transactions b LEFT JOIN finance_ledger_entries l ON b.ledger_id=l.id
           LEFT JOIN finance_journals j ON l.journal_id=j.id
           WHERE b.account_id=$1 AND b.transaction_date BETWEEN $2::text::date AND $3::text::date
           ORDER BY b.transaction_date DESC,b.id DESC LIMIT $4 OFFSET $5"#,
        id,
        from,
        to,
        PAGE_SIZE + 1,
        (n - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let statement = sqlx::query!(
        r#"SELECT coalesce(sum(b.amount) FILTER (WHERE b.direction='DEPOSIT'),0)::text AS "deposit!",
                  coalesce(sum(b.amount) FILTER (WHERE b.direction='WITHDRAWAL'),0)::text AS "withdrawal!",
                  count(*)::int AS "count!"
           FROM finance_bank_transactions b LEFT JOIN finance_ledger_entries l ON b.ledger_id=l.id
           LEFT JOIN finance_journals j ON l.journal_id=j.id
           WHERE b.account_id=$1 AND b.transaction_date<=$2::text::date
             AND (b.ledger_id IS NULL OR j.posting_date>$2::text::date)"#,
        id,
        to
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let book = sqlx::query!(
        r#"SELECT coalesce(sum(l.debit) FILTER (WHERE b.id IS NULL OR b.transaction_date>$2::text::date),0)::text AS "deposit!",
                  coalesce(sum(l.credit) FILTER (WHERE b.id IS NULL OR b.transaction_date>$2::text::date),0)::text AS "withdrawal!",
                  count(*) FILTER (WHERE b.id IS NULL OR b.transaction_date>$2::text::date)::int AS "count!",
                  coalesce(sum(l.debit-l.credit),0)::text AS "balance!"
           FROM finance_ledger_entries l JOIN finance_journals j ON l.journal_id=j.id
           LEFT JOIN finance_bank_transactions b ON b.ledger_id=l.id
           WHERE l.account_id=$1 AND j.posting_date<=$2::text::date AND j.posted_at IS NOT NULL"#,
        id,
        to
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let bank_unmatched =
        FinanceBankSummary::new(statement.deposit, statement.withdrawal, statement.count)?;
    let ledger_unmatched = FinanceBankSummary::new(book.deposit, book.withdrawal, book.count)?;
    let difference = (won(&bank_unmatched.net)? - won(&ledger_unmatched.net)?).to_string();
    let has_next = entries.len() > PAGE_SIZE as usize;
    let mut rows = Vec::new();
    for entry in entries.into_iter().take(PAGE_SIZE as usize) {
        rows.push(FinanceBankTransaction {
            id: entry.id,
            account_id: entry.account_id,
            transaction_date: entry.transaction_date,
            reference: entry.reference,
            direction: entry.direction,
            amount: entry.amount,
            ledger_id: entry.ledger_id,
            journal_number: entry.sequence.map(journal_number),
            posting_date: entry.posting_date,
            matched_at: entry
                .matched_ms
                .map(|ms| js_iso_string(ms).ok_or_else(ApiProblem::internal))
                .transpose()?,
            row_version: entry.row_version,
        });
    }
    Ok(FinanceBankWorkspace {
        rows,
        has_next,
        bank_unmatched,
        ledger_unmatched,
        ledger_balance: book.balance,
        difference,
    })
}

pub(crate) async fn register(tx: &mut Tx, cmd: &FinanceBankSave) -> Result<Value, ApiProblem> {
    let account_id = parse_id(&cmd.account_id)?;
    bank_account(tx, account_id, true).await?;
    let id = sqlx::query_scalar!(
        "INSERT INTO finance_bank_transactions (account_id,transaction_date,reference,direction,amount)
         VALUES ($1,$2::text::date,$3,$4,$5::text::numeric)
         ON CONFLICT(account_id,transaction_date,reference) DO NOTHING RETURNING id",
        account_id,
        cmd.transaction_date,
        cmd.reference,
        cmd.direction,
        cmd.amount
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::conflict("같은 계정과 거래일에 이미 등록한 참조번호입니다.", "DUPLICATE_BANK_REFERENCE"))?;
    Ok(json!({"id":id}))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceBankCandidate {
    id: Uuid,
    #[schema(format=Date)]
    posting_date: String,
    description: String,
    ordinal: i32,
    debit: String,
    credit: String,
    number: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceBankCandidates {
    rows: Vec<FinanceBankCandidate>,
    has_next: bool,
}

pub(crate) async fn candidates(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceBankCandidates, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, true).await?;
    let obj = search_params(query);
    let mut f = Fields::new(&obj);
    let id = f.uuid("id");
    let n = page(&mut f, obj.get("page").and_then(Value::as_str));
    let (id, n) = f.finish(|| Some((id?, n?)))?;
    let bank = sqlx::query!(
        r#"SELECT account_id,transaction_date,ledger_id,direction,amount::text AS "amount!"
           FROM finance_bank_transactions WHERE id=$1"#,
        parse_id(&id)?
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(unavailable)?;
    bank_account(&mut tx, bank.account_id, false).await?;
    if bank.ledger_id.is_some() {
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok(FinanceBankCandidates {
            rows: vec![],
            has_next: false,
        });
    }
    let records = sqlx::query!(
        r#"SELECT l.id,j.sequence,j.posting_date::text AS "posting_date!",j.description,l.ordinal,
                  l.debit::text AS "debit!",l.credit::text AS "credit!"
           FROM finance_ledger_entries l JOIN finance_journals j ON l.journal_id=j.id
           LEFT JOIN finance_bank_transactions b ON b.ledger_id=l.id
           WHERE l.account_id=$1 AND (CASE WHEN $2 THEN l.debit ELSE l.credit END)=$3::text::numeric
             AND b.id IS NULL AND j.posted_at IS NOT NULL
           ORDER BY abs(j.posting_date-$4::date),j.sequence DESC,l.ordinal LIMIT $5 OFFSET $6"#,
        bank.account_id,
        bank.direction == "DEPOSIT",
        bank.amount,
        bank.transaction_date,
        PAGE_SIZE + 1,
        (n - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = records.len() > PAGE_SIZE as usize;
    let rows = records
        .into_iter()
        .take(PAGE_SIZE as usize)
        .map(|r| FinanceBankCandidate {
            id: r.id,
            number: journal_number(r.sequence),
            posting_date: r.posting_date,
            description: r.description,
            ordinal: r.ordinal,
            debit: r.debit,
            credit: r.credit,
        })
        .collect();
    Ok(FinanceBankCandidates { rows, has_next })
}

pub(crate) async fn match_transaction(
    tx: &mut Tx,
    actor: Uuid,
    cmd: &FinanceBankMatch,
) -> Result<Value, ApiProblem> {
    let id = parse_id(&cmd.base.id)?;
    let bank = sqlx::query!(
        r#"SELECT account_id,ledger_id,direction,amount::text AS "amount!",row_version
           FROM finance_bank_transactions WHERE id=$1 FOR UPDATE"#,
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(unavailable)?;
    if bank.ledger_id.is_some() {
        return Err(linked());
    }
    version::check(bank.row_version, cmd.base.row_version)?;
    bank_account(tx, bank.account_id, false).await?;
    let ledger_id = parse_id(&cmd.ledger_id)?;
    let line = sqlx::query!(
        r#"SELECT l.account_id,l.debit::text AS "debit!",l.credit::text AS "credit!"
           FROM finance_ledger_entries l JOIN finance_journals j ON l.journal_id=j.id
           WHERE l.id=$1 AND j.posted_at IS NOT NULL FOR UPDATE OF l"#,
        ledger_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if !line.is_some_and(|l| {
        l.account_id == bank.account_id
            && (if bank.direction == "DEPOSIT" {
                l.debit
            } else {
                l.credit
            }) == bank.amount
    }) {
        return Err(ApiProblem::invalid(
            "은행 거래의 계정, 입출금 방향, 금액과 일치하는 전기 원장 행을 선택하세요.",
        ));
    }
    let used = sqlx::query_scalar!(
        "SELECT id FROM finance_bank_transactions WHERE ledger_id=$1",
        ledger_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if used.is_some() {
        return Err(linked());
    }
    let version = sqlx::query_scalar!(
        "UPDATE finance_bank_transactions SET ledger_id=$2,matched_by=$3,matched_at=date_trunc('milliseconds',$4::timestamptz),
         row_version=$5 WHERE id=$1 RETURNING row_version",
        id,
        ledger_id,
        actor,
        OffsetDateTime::now_utc(),
        version::next(bank.row_version)?
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id,"rowVersion":version}))
}

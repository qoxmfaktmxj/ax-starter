//! 수기 전표 저장과 전기. 분개 균형은 전기 시점에 검사한다.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    time::iso_date,
    validate::parse_id,
    version,
};
use ax_rules::attendance::parse_date;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::{Date, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    PAGE_SIZE,
    accounts::{self, FinanceWorkspaceAccount},
    authorize,
    dto::{FinanceJournalPost, FinanceJournalSave, page_number},
    posting::assert_posting_open,
    won,
};

pub fn journal_number(sequence: i64) -> String {
    document_number(DocumentKind::Journal, sequence)
}

#[derive(Debug, Clone, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FinanceLine {
    #[schema(format=Uuid)]
    pub account_id: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub debit: String,
    #[schema(pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub credit: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FinanceJournal {
    pub id: Uuid,
    pub number: String,
    #[schema(format=Date)]
    pub posting_date: String,
    pub description: String,
    pub lines: Vec<FinanceLine>,
    #[schema(pattern = "^(POSTED|DRAFT)$")]
    pub status: String,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceWorkspace {
    accounts: Vec<FinanceWorkspaceAccount>,
    journals: Vec<FinanceJournal>,
    has_next: bool,
}

struct JournalRow {
    id: Uuid,
    sequence: i64,
    posting_date: Date,
    description: String,
    lines: Json<Vec<FinanceLine>>,
    posted_at: Option<OffsetDateTime>,
    row_version: i32,
}

impl JournalRow {
    fn view(self) -> FinanceJournal {
        FinanceJournal {
            id: self.id,
            number: journal_number(self.sequence),
            posting_date: iso_date(self.posting_date),
            description: self.description,
            lines: self.lines.0,
            status: if self.posted_at.is_some() {
                "POSTED"
            } else {
                "DRAFT"
            }
            .to_owned(),
            row_version: self.row_version,
        }
    }
}

pub(crate) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinanceWorkspace, ApiProblem> {
    let (mut tx, _) = authorize::read(pool, session, false).await?;
    let page = page_number(query)?;
    let mut rows = sqlx::query_as!(
        JournalRow,
        r#"SELECT id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version
           FROM finance_journals ORDER BY sequence DESC LIMIT $1 OFFSET $2"#,
        PAGE_SIZE + 1,
        (page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let accounts = accounts::chart(&mut tx).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = rows.len() > PAGE_SIZE as usize;
    rows.truncate(PAGE_SIZE as usize);
    Ok(FinanceWorkspace {
        accounts,
        journals: rows.into_iter().map(JournalRow::view).collect(),
        has_next,
    })
}

async fn open(tx: &mut Tx, id: &str, expected: i64) -> Result<JournalRow, ApiProblem> {
    let row = sqlx::query_as!(
        JournalRow,
        r#"SELECT id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version
           FROM finance_journals WHERE id=$1 FOR UPDATE"#,
        parse_id(id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("전표를 찾을 수 없습니다."))?;
    version::check(row.row_version, expected)?;
    if row.posted_at.is_some() {
        return Err(ApiProblem::conflict(
            "이미 전기한 전표입니다.",
            "ALREADY_POSTED",
        ));
    }
    Ok(row)
}

pub fn validate_finance_posting(lines: &[FinanceLine]) -> Result<(), ApiProblem> {
    let mut balance = 0;
    for line in lines {
        let debit = won(&line.debit)?;
        let credit = won(&line.credit)?;
        if (debit > 0) == (credit > 0) {
            return Err(ApiProblem::invalid(
                "분개 행마다 차변과 대변 중 한쪽에만 금액을 입력하세요.",
            ));
        }
        balance += debit - credit;
    }
    if balance != 0 {
        return Err(ApiProblem::invalid(
            "차변 합계와 대변 합계가 같아야 전기할 수 있습니다.",
        ));
    }
    Ok(())
}

pub(crate) async fn ledger(tx: &mut Tx, id: Uuid, lines: &[FinanceLine]) -> Result<(), ApiProblem> {
    sqlx::query!(
        "INSERT INTO finance_ledger_entries (journal_id,ordinal,account_id,debit,credit)
         SELECT $1,ordinal::int,(line->>'accountId')::uuid,(line->>'debit')::numeric,(line->>'credit')::numeric
         FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS entries(line,ordinal)",
        id,
        json!(lines)
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

pub(crate) async fn save(tx: &mut Tx, cmd: &FinanceJournalSave) -> Result<Value, ApiProblem> {
    let current = match (&cmd.id, cmd.row_version) {
        (Some(id), Some(expected)) => Some(open(tx, id, expected).await?),
        _ => None,
    };
    let date = parse_date(&cmd.posting_date).ok_or_else(ApiProblem::internal)?;
    let old = current.as_ref().map_or(date, |r| r.posting_date);
    assert_posting_open(tx, &[old, date]).await?;
    accounts::validate(tx, &cmd.lines).await?;
    let lines = json!(cmd.lines);
    let saved = if let Some(row) = current {
        sqlx::query_as!(
            JournalRow,
            r#"UPDATE finance_journals SET posting_date=$2,description=$3,lines=$4,row_version=$5 WHERE id=$1
               RETURNING id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version"#,
            row.id,
            date,
            cmd.description,
            lines,
            version::next(row.row_version)?
        )
        .fetch_one(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            JournalRow,
            r#"INSERT INTO finance_journals (posting_date,description,lines) VALUES ($1,$2,$3)
               RETURNING id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version"#,
            date,
            cmd.description,
            lines
        )
        .fetch_one(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?;
    Ok(json!(saved.view()))
}

pub(crate) async fn post(tx: &mut Tx, cmd: &FinanceJournalPost) -> Result<Value, ApiProblem> {
    let row = open(tx, &cmd.id, cmd.row_version).await?;
    assert_posting_open(tx, &[row.posting_date]).await?;
    validate_finance_posting(&row.lines.0)?;
    accounts::validate(tx, &row.lines.0).await?;
    ledger(tx, row.id, &row.lines.0).await?;
    let posted = sqlx::query_as!(
        JournalRow,
        r#"UPDATE finance_journals SET posted_at=date_trunc('milliseconds',$2::timestamptz),row_version=$3 WHERE id=$1
           RETURNING id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version"#,
        row.id,
        OffsetDateTime::now_utc(),
        version::next(row.row_version)?
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!(posted.view()))
}

pub(crate) async fn insert_posted(
    tx: &mut Tx,
    id: Uuid,
    date: Date,
    input: FinanceJournalSave,
) -> Result<FinanceJournal, ApiProblem> {
    let posted = sqlx::query_as!(
        JournalRow,
        r#"INSERT INTO finance_journals (id,posting_date,description,lines,posted_at)
           VALUES ($1,$2,$3,$4,date_trunc('milliseconds',$5::timestamptz)) ON CONFLICT(id) DO NOTHING
           RETURNING id,sequence,posting_date,description,lines AS "lines: Json<Vec<FinanceLine>>",posted_at,row_version"#,
        id,
        date,
        input.description,
        json!(input.lines),
        OffsetDateTime::now_utc()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::conflict("이미 원장에 반영한 거래입니다.", "ALREADY_POSTED"))?;
    ledger(tx, posted.id, &input.lines).await?;
    Ok(posted.view())
}

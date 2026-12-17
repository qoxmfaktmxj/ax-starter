//! 회계기간 검토와 마감. 전기와 같은 월 잠금 아래에서 원장 근거를 다시 확인한다.
use ax_auth::context::PASSWORD_ISSUER;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    time::js_iso_string,
    version,
};
use ax_rules::attendance::unix_ms;
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    authorize,
    dto::{FinanceClosePeriod, FinanceReviewPeriod, month_query},
    posting::lock_finance_month,
    won,
};

#[derive(Deserialize, Serialize, ToSchema)]
struct FinancePeriodAccount {
    code: String,
    debit: String,
    credit: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinancePeriodEvidence {
    journal_count: i32,
    ledger_count: i64,
    debit: String,
    credit: String,
    accounts: Vec<FinancePeriodAccount>,
}

impl FinancePeriodEvidence {
    fn key(&self) -> String {
        let accounts: Vec<_> = self
            .accounts
            .iter()
            .map(|r| [&r.code, &r.debit, &r.credit])
            .collect();
        command::digest(&json!([
            self.journal_count,
            self.ledger_count,
            self.debit,
            self.credit,
            accounts
        ]))
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinancePeriod {
    month: String,
    draft_count: i32,
    current: FinancePeriodEvidence,
    #[schema(pattern = "^(OPEN|REVIEWED|CLOSED)$")]
    status: String,
    #[schema(required)]
    reviewed: Option<FinancePeriodEvidence>,
    #[schema(required)]
    reviewed_by: Option<String>,
    #[schema(required,format=DateTime)]
    reviewed_at: Option<String>,
    #[schema(required)]
    closed_by: Option<String>,
    #[schema(required,format=DateTime)]
    closed_at: Option<String>,
    #[schema(required)]
    row_version: Option<i32>,
    can_close: bool,
}

struct Period {
    id: Uuid,
    evidence: Value,
    reviewed_by: Uuid,
    reviewed_at: OffsetDateTime,
    closed_by: Option<Uuid>,
    closed_at: Option<OffsetDateTime>,
    row_version: i32,
}

impl Period {
    fn reviewed(&self) -> Result<FinancePeriodEvidence, ApiProblem> {
        FinancePeriodEvidence::deserialize(&self.evidence).map_err(|_| ApiProblem::internal())
    }
}

async fn lookup(tx: &mut Tx, month: &str) -> Result<Option<Period>, ApiProblem> {
    sqlx::query_as!(
        Period,
        "SELECT id,evidence,reviewed_by,reviewed_at,closed_by,closed_at,row_version FROM finance_periods WHERE month=$1",
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

struct Snapshot {
    draft_count: i32,
    current: FinancePeriodEvidence,
}

impl Snapshot {
    fn verify(&self) -> Result<(), ApiProblem> {
        if self.draft_count != 0 {
            return Err(ApiProblem::conflict(
                "이 기간의 전표 초안을 전기하거나 다른 기간으로 옮기세요.",
                "DRAFTS_REMAIN",
            ));
        }
        if self.current.debit != self.current.credit
            || self.current.ledger_count < i64::from(self.current.journal_count) * 2
        {
            return Err(ApiProblem::conflict(
                "기간 원장과 시산표의 차변/대변을 확인하세요.",
                "PERIOD_UNBALANCED",
            ));
        }
        Ok(())
    }
}

async fn evidence(tx: &mut Tx, month: &str) -> Result<Snapshot, ApiProblem> {
    let start = format!("{month}-01");
    let counts = sqlx::query!(
        r#"SELECT count(*) FILTER (WHERE posted_at IS NULL)::int AS "drafts!",
                  count(*) FILTER (WHERE posted_at IS NOT NULL)::int AS "journals!"
           FROM finance_journals WHERE posting_date>=$1::text::date
             AND posting_date<($1::text::date+interval '1 month')::date"#,
        start
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let rows = sqlx::query!(
        r#"SELECT a.code,sum(l.debit)::text AS "debit!",sum(l.credit)::text AS "credit!",
                  count(*)::int AS "line_count!"
           FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
           JOIN finance_accounts a ON a.id=l.account_id
           WHERE j.posting_date>=$1::text::date AND j.posting_date<($1::text::date+interval '1 month')::date
             AND j.posted_at IS NOT NULL GROUP BY a.code ORDER BY a.code"#,
        start
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (mut debit, mut credit, mut ledger_count) = (0i128, 0i128, 0i64);
    let mut accounts = Vec::new();
    for row in rows {
        debit += won(&row.debit)?;
        credit += won(&row.credit)?;
        ledger_count += i64::from(row.line_count);
        accounts.push(FinancePeriodAccount {
            code: row.code,
            debit: row.debit,
            credit: row.credit,
        });
    }
    Ok(Snapshot {
        draft_count: counts.drafts,
        current: FinancePeriodEvidence {
            journal_count: counts.journals,
            ledger_count,
            debit: debit.to_string(),
            credit: credit.to_string(),
            accounts,
        },
    })
}

fn timestamp(at: OffsetDateTime) -> Result<String, ApiProblem> {
    js_iso_string(unix_ms(at)).ok_or_else(ApiProblem::internal)
}

pub(crate) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<FinancePeriod, ApiProblem> {
    let (mut tx, actor) = authorize::read(pool, session, true).await?;
    let month = month_query(query)?;
    let period = lookup(&mut tx, &month).await?;
    let snapshot = evidence(&mut tx, &month).await?;
    let mut view = FinancePeriod {
        month,
        draft_count: snapshot.draft_count,
        current: snapshot.current,
        status: "OPEN".to_owned(),
        reviewed: None,
        reviewed_by: None,
        reviewed_at: None,
        closed_by: None,
        closed_at: None,
        row_version: None,
        can_close: false,
    };
    if let Some(p) = period {
        let names = sqlx::query!(
            r#"SELECT u.id,coalesce(e.name,CASE WHEN u.issuer=$3 THEN u.subject ELSE u.id::text END) AS "label!"
               FROM app_users u LEFT JOIN employees e ON e.id=u.employee_id WHERE u.id=$1 OR u.id=$2"#,
            p.reviewed_by,
            p.closed_by,
            PASSWORD_ISSUER
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let label = |id: Uuid| {
            names
                .iter()
                .find(|r| r.id == id)
                .map_or_else(|| id.to_string(), |r| r.label.clone())
        };
        let reviewed = p.reviewed()?;
        view.can_close = p.closed_at.is_none()
            && p.reviewed_by != actor.actor_id
            && view.draft_count == 0
            && view.current.debit == view.current.credit
            && reviewed.key() == view.current.key();
        view.status = if p.closed_at.is_some() {
            "CLOSED"
        } else {
            "REVIEWED"
        }
        .to_owned();
        view.reviewed = Some(reviewed);
        view.reviewed_by = Some(label(p.reviewed_by));
        view.reviewed_at = Some(timestamp(p.reviewed_at)?);
        view.closed_by = p.closed_by.map(label);
        view.closed_at = p.closed_at.map(timestamp).transpose()?;
        view.row_version = Some(p.row_version);
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(view)
}

async fn open(tx: &mut Tx, month: &str) -> Result<Option<Period>, ApiProblem> {
    lock_finance_month(tx, month).await?;
    let period = lookup(tx, month).await?;
    if period.as_ref().is_some_and(|p| p.closed_at.is_some()) {
        return Err(ApiProblem::conflict(
            "이미 마감한 회계기간입니다.",
            "PERIOD_CLOSED",
        ));
    }
    Ok(period)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinancePeriodResult {
    id: Uuid,
    row_version: i32,
}

pub(crate) async fn review(
    tx: &mut Tx,
    actor_id: Uuid,
    cmd: &FinanceReviewPeriod,
) -> Result<Value, ApiProblem> {
    let current = open(tx, &cmd.month).await?;
    let snapshot = evidence(tx, &cmd.month).await?;
    snapshot.verify()?;
    let data = json!(snapshot.current);
    let now = OffsetDateTime::now_utc();
    let saved = if let Some(p) = current {
        sqlx::query_as!(
            FinancePeriodResult,
            "UPDATE finance_periods SET evidence=$2,reviewed_by=$3,reviewed_at=date_trunc('milliseconds',$4::timestamptz),
             row_version=$5 WHERE id=$1 RETURNING id,row_version",
            p.id,
            data,
            actor_id,
            now,
            version::next(p.row_version)?
        )
        .fetch_one(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            FinancePeriodResult,
            "INSERT INTO finance_periods (month,evidence,reviewed_by,reviewed_at)
             VALUES ($1,$2,$3,date_trunc('milliseconds',$4::timestamptz)) RETURNING id,row_version",
            cmd.month,
            data,
            actor_id,
            now
        )
        .fetch_one(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?;
    Ok(json!(saved))
}

pub(crate) async fn close(
    tx: &mut Tx,
    actor_id: Uuid,
    cmd: &FinanceClosePeriod,
) -> Result<Value, ApiProblem> {
    let month = &cmd.review.month;
    let period = open(tx, month).await?.ok_or_else(|| {
        ApiProblem::conflict("마감을 확정하기 전에 기간을 검토하세요.", "REVIEW_REQUIRED")
    })?;
    version::check(period.row_version, cmd.row_version)?;
    if period.reviewed_by == actor_id {
        return Err(ApiProblem::new(
            StatusCode::FORBIDDEN,
            "SEPARATION_REQUIRED",
            "검토자와 다른 업무 계정으로 마감을 확정하세요.",
        ));
    }
    let snapshot = evidence(tx, month).await?;
    snapshot.verify()?;
    if period.reviewed()?.key() != snapshot.current.key() {
        return Err(ApiProblem::conflict(
            "검토 후 기간 원장이 바뀌었습니다. 다시 검토하세요.",
            "REVIEW_STALE",
        ));
    }
    let saved = sqlx::query_as!(
        FinancePeriodResult,
        "UPDATE finance_periods SET closed_by=$2,closed_at=date_trunc('milliseconds',$3::timestamptz),row_version=$4
         WHERE id=$1 RETURNING id,row_version",
        period.id,
        actor_id,
        OffsetDateTime::now_utc(),
        version::next(period.row_version)?
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!(saved))
}

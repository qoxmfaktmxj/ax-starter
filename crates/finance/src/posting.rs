//! 원천 업무가 재인가하고 시작한 트랜잭션에서 전표와 원장을 함께 기록한다.
use std::collections::BTreeSet;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    lock,
    money::Money,
    time::iso_date,
};
use serde_json::json;
use time::Date;
use uuid::Uuid;

pub use crate::journal::{FinanceJournal, FinanceLine};
pub use crate::payroll::{
    PAYROLL_ACCOUNT_TYPES, PayrollAccrual, PayrollJournalRole, PayrollPostingAmount,
    PayrollPostingAmounts, PayrollPostingLine, payroll_posting_amounts, post_payroll_accrual,
};
use crate::{
    accounts::{self, PAYABLE_CODE, RECEIVABLE_CODE},
    dto::FinanceJournalSave,
    journal,
};

pub async fn lock_finance_month(tx: &mut Tx, month: &str) -> Result<(), ApiProblem> {
    lock::xact_text(tx, &format!("finance.period:{month}")).await
}

pub async fn assert_posting_open(tx: &mut Tx, posting_dates: &[Date]) -> Result<(), ApiProblem> {
    let months: BTreeSet<_> = posting_dates
        .iter()
        .map(|d| iso_date(*d)[..7].to_owned())
        .collect();
    for month in months {
        lock_finance_month(tx, &month).await?;
        let closed = sqlx::query_scalar!(
            r#"SELECT closed_at IS NOT NULL AS "closed!" FROM finance_periods WHERE month=$1"#,
            month
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if closed == Some(true) {
            return Err(ApiProblem::conflict(
                "마감된 회계기간에는 전표를 저장하거나 전기할 수 없습니다.",
                "PERIOD_CLOSED",
            ));
        }
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PostingDetails {
    pub id: Uuid,
    pub posting_date: Date,
    pub description: String,
}

#[derive(Debug, Clone)]
pub enum FinanceSource {
    SalesInvoice {
        details: PostingDetails,
        amount: Money,
        party_id: Uuid,
        party_name: String,
        reference: String,
    },
    AssetAcquisition {
        details: PostingDetails,
        amount: Money,
        debit_account_id: Uuid,
        credit_account_id: Uuid,
    },
    AssetDepreciation {
        details: PostingDetails,
        amount: Money,
        debit_account_id: Uuid,
        credit_account_id: Uuid,
    },
}

pub async fn create_posted_journal(
    tx: &mut Tx,
    details: PostingDetails,
    lines: &[FinanceLine],
) -> Result<FinanceJournal, ApiProblem> {
    let fields = FinanceJournalSave::parse(&json!({
        "id":details.id,"rowVersion":1,"requestId":details.id,
        "postingDate":iso_date(details.posting_date),"description":details.description,"lines":lines,
    }))?;
    journal::validate_finance_posting(&fields.lines)?;
    assert_posting_open(tx, &[details.posting_date]).await?;
    journal::insert_posted(tx, details.id, details.posting_date, fields).await
}

pub(crate) async fn audit_source(tx: &mut Tx, actor: &Actor, id: Uuid) -> Result<(), ApiProblem> {
    let mut event = AuditEvent::new(actor, "finance.source.post", AuditOutcome::Success);
    event.subject_ids.push(id.to_string());
    event.changed_fields.push("ledger".to_owned());
    audit::write(tx, event).await
}

pub async fn post_finance_source(
    tx: &mut Tx,
    actor: &Actor,
    source: FinanceSource,
) -> Result<FinanceJournal, ApiProblem> {
    let (details, amount, asset_ids, debit_type, credit_types) = match &source {
        FinanceSource::SalesInvoice {
            details, amount, ..
        } => (details, amount, None, "ASSET", &["INCOME"][..]),
        FinanceSource::AssetAcquisition {
            details,
            amount,
            debit_account_id,
            credit_account_id,
        } => (
            details,
            amount,
            Some([*debit_account_id, *credit_account_id]),
            "ASSET",
            &["ASSET", "LIABILITY"][..],
        ),
        FinanceSource::AssetDepreciation {
            details,
            amount,
            debit_account_id,
            credit_account_id,
        } => (
            details,
            amount,
            Some([*debit_account_id, *credit_account_id]),
            "EXPENSE",
            &["ASSET"][..],
        ),
    };
    assert_posting_open(tx, &[details.posting_date]).await?;
    let choices = match asset_ids {
        None => accounts::locked(tx, &[], &[RECEIVABLE_CODE.to_owned(), "4100".to_owned()]).await?,
        Some(ids) => accounts::locked(tx, &ids, &[]).await?,
    };
    let debit = choices
        .iter()
        .find(|a| asset_ids.map_or(a.code == RECEIVABLE_CODE, |ids| a.id == ids[0]));
    let credit = choices
        .iter()
        .find(|a| asset_ids.map_or(a.code == "4100", |ids| a.id == ids[1]));
    let (debit, credit) = debit
        .zip(credit)
        .filter(|(d, c)| {
            d.active
                && c.active
                && d.id != c.id
                && d.account_type == debit_type
                && credit_types.contains(&c.account_type.as_str())
        })
        .ok_or_else(|| {
            ApiProblem::invalid(if asset_ids.is_none() {
                "매출채권(1100)과 매출(4100) 계정의 사용 상태와 분류를 확인하세요."
            } else {
                "자산 전기에 사용할 계정과목의 사용 상태와 분류를 확인하세요."
            })
        })?;
    if let Some(ids) = asset_ids {
        if [debit, credit]
            .iter()
            .any(|a| matches!(a.code.as_str(), RECEIVABLE_CODE | PAYABLE_CODE))
        {
            return Err(ApiProblem::invalid(
                "자산 전표에는 매출채권이나 매입채무 계정을 사용할 수 없습니다.",
            ));
        }
        accounts::assert_inventory_accounts_unrestricted(tx, &ids, false).await?;
    }
    let amount = amount.to_string();
    let lines = [
        FinanceLine {
            account_id: debit.id.to_string(),
            debit: amount.clone(),
            credit: "0".into(),
        },
        FinanceLine {
            account_id: credit.id.to_string(),
            debit: "0".into(),
            credit: amount.clone(),
        },
    ];
    let posted = create_posted_journal(tx, details.clone(), &lines).await?;
    if let FinanceSource::SalesInvoice {
        party_id,
        party_name,
        reference,
        ..
    } = source
    {
        sqlx::query!(
            "INSERT INTO finance_open_items (id,side,party_id,party_name,reference,account_id,amount)
             VALUES ($1,'AR',$2,$3,$4,$5,$6::text::numeric)",
            posted.id,
            party_id,
            party_name,
            reference,
            debit.id,
            amount
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    audit_source(tx, actor, posted.id).await?;
    Ok(posted)
}

//! 재고평가의 계정 검증, 개시 잔액과 원천 전기. 업무 권한은 호출자가 판정한다.
use std::collections::HashSet;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    lock,
    money::Money,
    validate::validation_problem,
    write::RowLock,
};
use time::Date;
use uuid::Uuid;

use crate::{
    accounts::{self, CASH_CODE, FinanceAccount, PAYABLE_CODE, RECEIVABLE_CODE},
    posting::{
        FinanceJournal, FinanceLine, PostingDetails, assert_posting_open, create_posted_journal,
    },
};

pub async fn lock_inventory(tx: &mut Tx, org_id: Uuid) -> Result<(), ApiProblem> {
    lock::xact_text(tx, &format!("inventory:{org_id}")).await
}

#[derive(Debug, Clone, Default)]
pub struct InventoryAccountMapping {
    pub inventory_account_id: Option<Uuid>,
    pub received_not_billed_account_id: Option<Uuid>,
    pub cogs_account_id: Option<Uuid>,
    pub adjustment_account_id: Option<Uuid>,
    pub price_variance_account_id: Option<Uuid>,
}

impl InventoryAccountMapping {
    fn entries(&self) -> impl Iterator<Item = (Uuid, &'static str)> {
        [
            (self.inventory_account_id, "ASSET"),
            (self.received_not_billed_account_id, "LIABILITY"),
            (self.cogs_account_id, "EXPENSE"),
            (self.adjustment_account_id, "EXPENSE"),
            (self.price_variance_account_id, "EXPENSE"),
        ]
        .into_iter()
        .filter_map(|(id, kind)| id.map(|id| (id, kind)))
    }
}

fn account_error() -> ApiProblem {
    ApiProblem::invalid("재고평가 계정의 분류와 사용 상태를 확인하세요.")
}

pub async fn validate_inventory_accounts(
    tx: &mut Tx,
    mapping: &InventoryAccountMapping,
    lock: RowLock,
) -> Result<(), ApiProblem> {
    let ids: Vec<_> = mapping.entries().map(|(id, _)| id).collect();
    if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
        return Err(ApiProblem::invalid(
            "재고평가 역할마다 서로 다른 계정을 선택하세요.",
        ));
    }
    let found = match lock {
        RowLock::Share => accounts::locked(tx, &ids, &[]).await?,
        RowLock::Update => sqlx::query_as!(
            FinanceAccount,
            "SELECT id,code,name,type AS account_type,active,is_bank,row_version FROM finance_accounts
             WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE",
            &ids
        )
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?,
        _ => return Err(ApiProblem::internal()),
    };
    for (id, kind) in mapping.entries() {
        if !found.iter().any(|a| {
            a.id == id
                && a.active
                && !a.is_bank
                && a.account_type == kind
                && !matches!(
                    a.code.as_str(),
                    CASH_CODE | "2200" | "2300" | "5100" | PAYABLE_CODE | RECEIVABLE_CODE
                )
        }) {
            return Err(account_error());
        }
    }
    Ok(())
}

async fn loss_account(
    tx: &mut Tx,
    mapping: &InventoryAccountMapping,
    id: Option<Uuid>,
) -> Result<Uuid, ApiProblem> {
    let invalid = || ApiProblem::invalid("폐기 손실은 사용 중인 비용 계정을 선택하세요.");
    let id = id.ok_or_else(invalid)?;
    let accounts = accounts::locked(tx, &[id], &[]).await?;
    if !accounts.iter().any(|a| {
        a.active
            && a.account_type == "EXPENSE"
            && !a.is_bank
            && !matches!(a.code.as_str(), PAYABLE_CODE | RECEIVABLE_CODE)
    }) || mapping.entries().any(|(key, _)| key == id)
    {
        return Err(invalid());
    }
    Ok(id)
}

async fn balance(
    tx: &mut Tx,
    account_id: Uuid,
    cutoff: Date,
    journal: Option<Uuid>,
) -> Result<Money, ApiProblem> {
    let amount = sqlx::query_scalar!(
        r#"SELECT coalesce(sum(l.debit-l.credit),0)::text AS "amount!"
           FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
           WHERE l.account_id=$1 AND j.posting_date<=$2 AND j.posted_at IS NOT NULL
             AND ($3::uuid IS NULL OR j.id=$3)"#,
        account_id,
        cutoff,
        journal
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    amount.parse().map_err(|_| ApiProblem::internal())
}

pub async fn inventory_ledger_balance(
    tx: &mut Tx,
    account_id: Uuid,
    cutoff: Date,
) -> Result<Money, ApiProblem> {
    balance(tx, account_id, cutoff, None).await
}

#[derive(Debug, Clone)]
pub struct InventoryOpening {
    pub inventory_account_id: Uuid,
    pub effective_date: Date,
    pub amount: Money,
    pub journal_id: Option<Uuid>,
    pub received_not_billed_account_id: Option<Uuid>,
}

fn validate_money(amount: Money) -> Result<(), ApiProblem> {
    if amount.scale() != 0 || amount < Money::ZERO || amount > Money::from(9_999_999_999_999_999i64)
    {
        return Err(validation_problem([(
            vec![],
            "금액은 16자리 이하의 원 단위 정수로 입력하세요.".to_owned(),
        )]));
    }
    Ok(())
}

pub async fn verify_inventory_opening(
    tx: &mut Tx,
    input: InventoryOpening,
) -> Result<(), ApiProblem> {
    let id = input.inventory_account_id;
    let date = input.effective_date;
    validate_money(input.amount)?;
    assert_posting_open(tx, &[date]).await?;
    validate_inventory_accounts(
        tx,
        &InventoryAccountMapping {
            inventory_account_id: Some(id),
            ..Default::default()
        },
        RowLock::Update,
    )
    .await?;
    if inventory_ledger_balance(tx, id, date).await? != input.amount {
        return Err(ApiProblem::invalid(
            "개시 재고평가액과 재고자산 계정 원장 잔액이 일치해야 합니다.",
        ));
    }
    let future = sqlx::query_scalar!(
        "SELECT l.id FROM finance_ledger_entries l JOIN finance_journals j ON j.id=l.journal_id
         WHERE (l.account_id=$1 OR l.account_id=$2) AND j.posting_date>$3 AND j.posted_at IS NOT NULL LIMIT 1",
        id,
        input.received_not_billed_account_id,
        date
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if future.is_some() {
        return Err(ApiProblem::invalid(
            "개시일 이후 재고자산 계정에 전기된 내역을 먼저 확인하세요.",
        ));
    }
    match (input.amount == Money::ZERO, input.journal_id) {
        (true, None) => Ok(()),
        (false, Some(journal)) => {
            if balance(tx, id, date, Some(journal)).await? != input.amount {
                return Err(ApiProblem::invalid(
                    "선택한 기전기 개시 전표의 재고자산 금액을 확인하세요.",
                ));
            }
            Ok(())
        }
        _ => Err(ApiProblem::invalid(
            "잔액이 있는 경우 기존 개시 전표를 선택하세요.",
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InventoryKind {
    PurchaseReceipt,
    Receipt,
    Issue,
    Sale,
    SaleReturn,
    PurchaseReturn,
    Scrap,
    NoGl,
}

#[derive(Debug, Clone)]
pub struct InventoryAccountingSource {
    pub details: PostingDetails,
    pub kind: InventoryKind,
    pub amount: Money,
    pub accounts: InventoryAccountMapping,
    pub loss_account_id: Option<Uuid>,
    pub clearing_amount: Option<Money>,
}

fn line(account_id: Uuid, debit: Money, credit: Money) -> FinanceLine {
    FinanceLine {
        account_id: account_id.to_string(),
        debit: debit.to_string(),
        credit: credit.to_string(),
    }
}

fn variance_line(account: Uuid, difference: Money) -> FinanceLine {
    line(
        account,
        difference.max(Money::ZERO),
        (-difference).max(Money::ZERO),
    )
}

fn purchase_return(source: &InventoryAccountingSource) -> Result<Vec<FinanceLine>, ApiProblem> {
    let amount = source.amount;
    let clearing = source.clearing_amount.unwrap_or(amount);
    validate_money(clearing)?;
    let mut lines = Vec::new();
    if clearing != Money::ZERO {
        lines.push(line(
            source
                .accounts
                .received_not_billed_account_id
                .ok_or_else(account_error)?,
            clearing,
            Money::ZERO,
        ));
    }
    if amount != Money::ZERO {
        lines.push(line(
            source
                .accounts
                .inventory_account_id
                .ok_or_else(account_error)?,
            Money::ZERO,
            amount,
        ));
    }
    if amount != clearing {
        let variance = source
            .accounts
            .price_variance_account_id
            .ok_or_else(|| ApiProblem::invalid("매입가격차이 계정을 확인하세요."))?;
        lines.push(variance_line(variance, amount - clearing));
    }
    Ok(lines)
}

pub async fn post_inventory_accounting(
    tx: &mut Tx,
    actor: &Actor,
    source: InventoryAccountingSource,
) -> Result<Option<FinanceJournal>, ApiProblem> {
    use InventoryKind::*;
    if source.details.posting_date.year() < 1 {
        return Err(validation_problem([(vec![], "Invalid input".to_owned())]));
    }
    validate_money(source.amount)?;
    assert_posting_open(tx, &[source.details.posting_date]).await?;
    let map = &source.accounts;
    let loss = if source.kind == Scrap {
        Some(loss_account(tx, map, source.loss_account_id).await?)
    } else {
        None
    };
    let lines = match source.kind {
        PurchaseReturn => purchase_return(&source)?,
        NoGl => return Ok(None),
        _ if source.amount == Money::ZERO => return Ok(None),
        kind => {
            let inv = map.inventory_account_id;
            let (debit, credit) = match kind {
                PurchaseReceipt => (inv, map.received_not_billed_account_id),
                Receipt => (inv, map.adjustment_account_id),
                Issue => (map.adjustment_account_id, inv),
                Sale => (map.cogs_account_id, inv),
                SaleReturn => (inv, map.cogs_account_id),
                Scrap => (loss, inv),
                NoGl | PurchaseReturn => unreachable!(),
            };
            vec![
                line(debit.ok_or_else(account_error)?, source.amount, Money::ZERO),
                line(
                    credit.ok_or_else(account_error)?,
                    Money::ZERO,
                    source.amount,
                ),
            ]
        }
    };
    if lines.is_empty() {
        return Ok(None);
    }
    validate_inventory_accounts(tx, map, RowLock::Share).await?;
    let posted = create_posted_journal(tx, source.details, &lines).await?;
    let mut event = AuditEvent::new(actor, "finance.inventory.post", AuditOutcome::Success);
    event.subject_ids.push(posted.id.to_string());
    event.changed_fields.push("ledger".to_owned());
    audit::write(tx, event).await?;
    Ok(Some(posted))
}

#[derive(Debug, Clone)]
pub struct InvoiceLineInput {
    pub payable_account_id: Uuid,
    pub received_not_billed_account_id: Uuid,
    pub price_variance_account_id: Uuid,
    pub amount: Money,
    pub receipt_amount: Money,
}

pub fn inventory_invoice_lines(input: InvoiceLineInput) -> Vec<FinanceLine> {
    let mut lines = vec![line(input.payable_account_id, Money::ZERO, input.amount)];
    if input.receipt_amount != Money::ZERO {
        lines.push(line(
            input.received_not_billed_account_id,
            input.receipt_amount,
            Money::ZERO,
        ));
    }
    if input.amount != input.receipt_amount {
        lines.push(variance_line(
            input.price_variance_account_id,
            input.amount - input.receipt_amount,
        ));
    }
    lines
}

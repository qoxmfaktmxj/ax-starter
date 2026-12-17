//! 급여 명세의 계정별 지급, 공제, 미지급금 전기.
use std::collections::BTreeMap;

use ax_kernel::{ApiProblem, actor::Actor, db::Tx, money::Money};
use serde::Serialize;

use crate::{
    accounts,
    posting::{
        FinanceJournal, FinanceLine, PostingDetails, assert_posting_open, audit_source,
        create_posted_journal,
    },
};

#[derive(Debug, Clone)]
pub struct PayrollAccrual {
    pub details: PostingDetails,
    pub gross: Money,
    pub deduction: Money,
    pub net: Money,
    pub lines: Option<Vec<PayrollPostingLine>>,
}

#[derive(Debug, Clone)]
pub struct PayrollPostingLine {
    pub kind: String,
    pub amount: Money,
    pub account_code: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PayrollJournalRole {
    Earning,
    Payable,
    Deduction,
}

use PayrollJournalRole::{Deduction, Earning, Payable};
pub const PAYROLL_ACCOUNT_TYPES: [&[&str]; 3] =
    [&["EXPENSE"], &["LIABILITY"], &["LIABILITY", "ASSET"]];

#[derive(Debug, Clone, Serialize)]
pub struct PayrollPostingAmount {
    pub code: String,
    pub debit: String,
    pub credit: String,
    pub role: PayrollJournalRole,
}

pub type PayrollPostingAmounts = Vec<PayrollPostingAmount>;

fn invalid() -> ApiProblem {
    ApiProblem::invalid("급여 지급/공제 합계와 실지급액을 확인하세요.")
}

fn signed_won(amount: &Money) -> Result<i128, ApiProblem> {
    let value = amount.to_string().parse::<i128>().map_err(|_| invalid())?;
    if value.abs() > 999_999_999_999_999 {
        return Err(invalid());
    }
    Ok(value)
}

pub fn payroll_posting_amounts(
    gross: &Money,
    deduction: &Money,
    net: &Money,
    lines: Option<&[PayrollPostingLine]>,
) -> Result<PayrollPostingAmounts, ApiProblem> {
    let mut balances = BTreeMap::<String, (PayrollJournalRole, i128)>::new();
    let mut add = |code: &str, role: PayrollJournalRole, amount: i128| -> Result<(), ApiProblem> {
        let entry = balances.entry(code.to_owned()).or_insert((role, 0));
        if entry.0 != role {
            return Err(invalid());
        }
        entry.1 += amount;
        Ok(())
    };
    if let Some(lines) = lines {
        for line in lines {
            let amount = signed_won(&line.amount)?;
            let code = line.account_code.as_deref();
            if line.kind == "earning" {
                add(code.unwrap_or("5100"), Earning, amount)?;
            } else {
                add(code.unwrap_or("2300"), Deduction, -amount)?;
            }
        }
    } else {
        add("5100", Earning, signed_won(gross)?)?;
        add("2300", Deduction, -signed_won(deduction)?)?;
    }
    add("2200", Payable, -signed_won(net)?)?;
    let mut earned = 0i128;
    let mut total = 0i128;
    let mut amounts = Vec::new();
    for (code, (role, balance)) in balances {
        if balance == 0 {
            continue;
        }
        if balance.abs() > 9_999_999_999_999_999 {
            return Err(invalid());
        }
        if role == Earning {
            earned += balance;
        }
        total += balance;
        amounts.push(PayrollPostingAmount {
            code,
            role,
            debit: balance.max(0).to_string(),
            credit: (-balance).max(0).to_string(),
        });
    }
    if total != 0 || earned.to_string() != gross.to_string() {
        return Err(invalid());
    }
    // 계정코드 순으로 모은 후 역할 순서로 안정 정렬한다.
    amounts.sort_by_key(|part| part.role);
    Ok(amounts)
}

pub async fn post_payroll_accrual(
    tx: &mut Tx,
    actor: &Actor,
    source: PayrollAccrual,
) -> Result<FinanceJournal, ApiProblem> {
    assert_posting_open(tx, &[source.details.posting_date]).await?;
    let amounts = payroll_posting_amounts(
        &source.gross,
        &source.deduction,
        &source.net,
        source.lines.as_deref(),
    )?;
    let codes = amounts.iter().map(|a| a.code.clone()).collect::<Vec<_>>();
    let choices = accounts::locked(tx, &[], &codes).await?;
    let mut lines = Vec::new();
    for part in amounts {
        let account = choices
            .iter()
            .find(|a| {
                a.code == part.code
                    && a.active
                    && PAYROLL_ACCOUNT_TYPES[part.role as usize].contains(&a.account_type.as_str())
            })
            .ok_or_else(|| {
                ApiProblem::invalid(&match part.role {
                    Earning => format!(
                        "급여 지급 계정({})의 사용 상태와 비용 분류를 확인하세요.",
                        part.code
                    ),
                    Payable => "미지급급여(2200) 계정의 사용 상태와 분류를 확인하세요.".to_owned(),
                    Deduction => format!(
                        "급여 공제 계정({})의 사용 상태와 부채/자산 분류를 확인하세요.",
                        part.code
                    ),
                })
            })?;
        lines.push(FinanceLine {
            account_id: account.id.to_string(),
            debit: part.debit,
            credit: part.credit,
        });
    }
    let posted = create_posted_journal(tx, source.details, &lines).await?;
    audit_source(tx, actor, posted.id).await?;
    Ok(posted)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    fn line(code: &str, kind: &str, amount: i64) -> PayrollPostingLine {
        PayrollPostingLine {
            kind: kind.into(),
            amount: Money::from(amount),
            account_code: Some(code.into()),
        }
    }

    #[test]
    fn grouped_amounts_preserve_signed_corrections_and_role_order() {
        let lines = [
            line("2310", "statutoryDeduction", -5),
            line("5100", "earning", 300),
            line("2300", "statutoryDeduction", 95),
            line("5100", "earning", -10),
            line("5110", "earning", 10),
        ];
        let parts = payroll_posting_amounts(
            &Money::from(300),
            &Money::from(90),
            &Money::from(210),
            Some(&lines),
        )
        .unwrap();
        assert_eq!(
            json!(parts),
            json!([
                {"code":"5100","role":"earning","debit":"290","credit":"0"},
                {"code":"5110","role":"earning","debit":"10","credit":"0"},
                {"code":"2200","role":"payable","debit":"0","credit":"210"},
                {"code":"2300","role":"deduction","debit":"0","credit":"95"},
                {"code":"2310","role":"deduction","debit":"5","credit":"0"}
            ])
        );
    }

    #[test]
    fn conflicting_roles_and_unbalanced_payroll_are_rejected() {
        let gross = Money::from(100);
        let deduction = Money::from(10);
        let net = Money::from(90);
        let lines = [
            line("5100", "earning", 100),
            line("5100", "statutoryDeduction", 10),
        ];
        assert!(payroll_posting_amounts(&gross, &deduction, &net, Some(&lines)).is_err());
        assert!(payroll_posting_amounts(&gross, &deduction, &gross, None).is_err());
        assert!(
            payroll_posting_amounts(
                &Money::from(1_000_000_000_000_000i64),
                &Money::ZERO,
                &net,
                None
            )
            .is_err()
        );
    }
}

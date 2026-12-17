//! 급여 비과세, 지방소득세와 계정별 전표. TS packages/core/payroll-tax.ts.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use utoipa::ToSchema;

pub const MEAL_ALLOWANCE_MONTHLY_LIMIT: i128 = 200_000;
pub const LOCAL_INCOME_TAX_RULE: &str = "근로소득분 소득세의 10%, 10원 미만 절사";
pub const LOCAL_INCOME_TAX_SOURCE: &str = "https://www.law.go.kr/LSW/lsLinkProc.do?lsNm=%EC%A7%80%EB%B0%A9%EC%84%B8%EB%B2%95&joNo=010313&mode=11";
pub const EARNING_ACCOUNT: &str = "5100";
pub const DEDUCTION_ACCOUNT: &str = "2300";
pub const LOCAL_INCOME_TAX_ACCOUNT: &str = "2310";
pub const PAYABLE_ACCOUNT: &str = "2200";

pub fn whole_won(value: &str, digits: usize) -> bool {
    (1..=digits).contains(&value.len())
        && (value == "0" || !value.starts_with('0'))
        && value.bytes().all(|b| b.is_ascii_digit())
}

fn signed_won(value: &str) -> Option<i128> {
    if !whole_won(value.strip_prefix('-').unwrap_or(value), 15) {
        return None;
    }
    value.parse().ok()
}

pub fn local_income_tax(income_tax: &str) -> Result<String, &'static str> {
    let amount = signed_won(income_tax)
        .filter(|_| !income_tax.starts_with('-'))
        .ok_or("소득세는 0원 이상의 원 단위 금액이어야 합니다.")?;
    Ok((amount / 100 * 10).to_string())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PayrollTaxLine {
    pub kind: String,
    pub amount: String,
    pub non_taxable: Option<String>,
    pub account_code: Option<String>,
}

pub fn non_taxable_amount(
    lines: &[PayrollTaxLine],
    meal_exempt: bool,
) -> Result<String, &'static str> {
    if !meal_exempt {
        return Ok("0".to_owned());
    }
    let mut meal = 0_i128;
    for line in lines
        .iter()
        .filter(|l| l.kind == "earning" && l.non_taxable.as_deref() == Some("MEAL"))
    {
        meal += signed_won(&line.amount).ok_or("급여 금액은 원 단위여야 합니다.")?;
    }
    Ok(meal.clamp(0, MEAL_ALLOWANCE_MONTHLY_LIMIT).to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub enum PayrollJournalRole {
    Earning,
    Payable,
    Deduction,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct PayrollJournalLine {
    pub code: String,
    pub debit: String,
    pub credit: String,
    pub role: PayrollJournalRole,
}

pub fn payroll_journal_lines(
    lines: &[PayrollTaxLine],
    net: &str,
) -> Result<Vec<PayrollJournalLine>, &'static str> {
    use PayrollJournalRole::{Deduction, Earning, Payable};
    let mut balances = BTreeMap::new();
    let mut add = |code: String, role: PayrollJournalRole, amount: i128| {
        let (existing, balance) = balances.entry(code).or_insert((role, 0_i128));
        if *existing != role {
            return Err("한 계정을 지급과 공제에 함께 쓸 수 없습니다.");
        }
        *balance += amount;
        Ok(())
    };
    for line in lines {
        let amount = signed_won(&line.amount).ok_or("급여 금액은 원 단위여야 합니다.")?;
        let (default, role, balance) = if line.kind == "earning" {
            (EARNING_ACCOUNT, Earning, amount)
        } else {
            (DEDUCTION_ACCOUNT, Deduction, -amount)
        };
        add(
            line.account_code.as_deref().unwrap_or(default).to_owned(),
            role,
            balance,
        )?;
    }
    let net = signed_won(net).ok_or("실지급액은 원 단위여야 합니다.")?;
    add(PAYABLE_ACCOUNT.to_owned(), Payable, -net)?;
    if balances.values().map(|(_, amount)| amount).sum::<i128>() != 0 {
        return Err("지급 합계는 공제 합계와 실지급액의 합과 같아야 합니다.");
    }
    let mut result = balances
        .into_iter()
        .filter(|(_, (_, balance))| *balance != 0)
        .map(|(code, (role, balance))| PayrollJournalLine {
            code,
            role,
            debit: balance.max(0).to_string(),
            credit: (-balance).max(0).to_string(),
        })
        .collect::<Vec<_>>();
    // BTreeMap의 숫자 문자열 계정 순서를 같은 역할 안에서 유지한다.
    result.sort_by_key(|row| row.role);
    Ok(result)
}

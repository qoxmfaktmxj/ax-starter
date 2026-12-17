//! packages/core/severance-tax.ts의 공제표, 월수 판정과 단계별 절사.
use crate::{
    attendance::parse_date,
    severance::{SeveranceIssue, won, work_date},
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub const RULE_VERSION: &str = "KR-RETIREMENT-INCOME-TAX-2023-v1";
pub const EFFECTIVE_FROM: &str = "2023-01-01";

#[derive(Debug, Deserialize)]
pub struct Exclusion {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeveranceTaxInput {
    pub retirement_income: String,
    pub hire_date: String,
    pub last_employment_date: String,
    pub service_exclusions: Vec<Exclusion>,
    pub irp_transfer: String,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SeveranceTaxResult {
    pub status: String,
    pub issues: Vec<SeveranceIssue>,
    pub rule_version: String,
    pub retirement_income: String,
    #[schema(required)]
    pub service_months: Option<i32>,
    #[schema(required)]
    pub excluded_months: Option<i32>,
    #[schema(required)]
    pub service_years: Option<i32>,
    #[schema(required)]
    pub service_year_deduction: Option<String>,
    #[schema(required)]
    pub converted_salary: Option<String>,
    #[schema(required)]
    pub converted_salary_deduction: Option<String>,
    #[schema(required)]
    pub tax_base: Option<String>,
    #[schema(required)]
    pub converted_tax: Option<String>,
    #[schema(required)]
    pub income_tax: Option<String>,
    #[schema(required)]
    pub local_income_tax: Option<String>,
    pub irp_transfer: String,
    #[schema(required)]
    pub deferred_income_tax: Option<String>,
    #[schema(required)]
    pub deferred_local_income_tax: Option<String>,
    #[schema(required)]
    pub withheld_income_tax: Option<String>,
    #[schema(required)]
    pub withheld_local_income_tax: Option<String>,
    #[schema(required)]
    pub cash_payout: Option<String>,
}

pub fn service_year_deduction(years: i32) -> i128 {
    let n = i128::from(years);
    match years {
        ..=5 => n * 1_000_000,
        6..=10 => 5_000_000 + (n - 5) * 2_000_000,
        11..=20 => 15_000_000 + (n - 10) * 2_500_000,
        _ => 40_000_000 + (n - 20) * 3_000_000,
    }
}

fn bracket(amount: i128, rows: &[(i128, i128, i128)]) -> i128 {
    // 아래 경계를 넘은 마지막 구간의 기초 금액, 백분율을 쓴다.
    let &(from, base, rate) = rows.iter().rev().find(|r| amount > r.0).unwrap_or(&rows[0]);
    base + (amount - from) * rate / 100
}

pub fn converted_salary_deduction(amount: i128) -> i128 {
    bracket(
        amount,
        &[
            (0, 0, 100),
            (8_000_000, 8_000_000, 60),
            (70_000_000, 45_200_000, 55),
            (100_000_000, 61_700_000, 45),
            (300_000_000, 151_700_000, 35),
        ],
    )
}

pub fn basic_income_tax(amount: i128) -> i128 {
    bracket(
        amount,
        &[
            (0, 0, 6),
            (14_000_000, 840_000, 15),
            (50_000_000, 6_240_000, 24),
            (88_000_000, 15_360_000, 35),
            (150_000_000, 37_060_000, 38),
            (300_000_000, 94_060_000, 40),
            (500_000_000, 174_060_000, 42),
            (1_000_000_000, 384_060_000, 45),
        ],
    )
}

pub fn service_months(from: &str, to: &str, include_partial: bool) -> Option<i32> {
    let start = parse_date(from)?;
    let end = parse_date(to)?.next_day()?;
    let months = (end.year() - start.year()) * 12 + i32::from(end.month() as u8)
        - i32::from(start.month() as u8);
    let day = start.day().min(end.month().length(end.year()));
    Some(
        months
            + match end.day().cmp(&day) {
                std::cmp::Ordering::Less if !include_partial => -1,
                std::cmp::Ordering::Greater if include_partial => 1,
                _ => 0,
            },
    )
}

pub fn calculate_severance_tax(input: &SeveranceTaxInput) -> SeveranceTaxResult {
    let mut result = SeveranceTaxResult {
        status: "REVIEW_REQUIRED".into(),
        rule_version: RULE_VERSION.into(),
        retirement_income: input.retirement_income.clone(),
        irp_transfer: input.irp_transfer.clone(),
        ..Default::default()
    };
    let start = input.hire_date.as_str();
    let last = input.last_employment_date.as_str();
    if !work_date(start) || !work_date(last) || start > last {
        result.issues.push(SeveranceIssue::new(
            "SERVICE_DATES",
            "입사일과 마지막 재직일을 확인하세요.",
        ));
    } else if last < EFFECTIVE_FROM {
        result.issues.push(SeveranceIssue::new(
            "RULE_PERIOD",
            "2023년 1월 1일 전 퇴직분은 퇴직소득세 자동 산정 범위가 아닙니다.",
        ));
    }
    let amounts = won(&input.retirement_income).zip(won(&input.irp_transfer));
    match amounts {
        None => result.issues.push(SeveranceIssue::new(
            "AMOUNT",
            "퇴직소득금액과 IRP 이전액을 확인하세요.",
        )),
        Some((income, irp)) if irp > income => result.issues.push(SeveranceIssue::new(
            "IRP_EXCEEDS",
            "IRP 이전액은 퇴직소득금액을 초과할 수 없습니다.",
        )),
        _ => {}
    }
    let mut exclusions = input.service_exclusions.iter().collect::<Vec<_>>();
    exclusions.sort_by_key(|row| &row.from);
    if exclusions.iter().enumerate().any(|(i, r)| {
        !work_date(&r.from)
            || !work_date(&r.to)
            || r.from > r.to
            || r.from.as_str() < start
            || r.to.as_str() > last
            || (i > 0 && r.from <= exclusions[i - 1].to)
    }) {
        result.issues.push(SeveranceIssue::new(
            "SERVICE_EXCLUSION",
            "근속 제외기간이 재직 범위 안에서 겹치지 않는지 확인하세요.",
        ));
    }
    let Some((income, irp)) = amounts.filter(|_| result.issues.is_empty()) else {
        return result;
    };
    let months = service_months(start, last, true).unwrap_or(0);
    let excluded: i32 = exclusions
        .iter()
        .filter_map(|p| service_months(&p.from, &p.to, false))
        .sum();
    let years = ((months - excluded + 11) / 12).max(1);
    let deduction = service_year_deduction(years).min(income);
    let converted = (income - deduction) * 12 / i128::from(years);
    let converted_deduction = converted_salary_deduction(converted);
    let tax_base = (converted - converted_deduction).max(0);
    let converted_tax = basic_income_tax(tax_base);
    let tax = converted_tax * i128::from(years) / 12;
    let deferred = if income == 0 { 0 } else { tax * irp / income };
    let withheld = (tax - deferred) / 10 * 10;
    let local = withheld / 100 * 10;
    result.status = "CALCULATED".into();
    result.service_months = Some(months);
    result.excluded_months = Some(excluded);
    result.service_years = Some(years);
    result.service_year_deduction = Some(deduction.to_string());
    result.converted_salary = Some(converted.to_string());
    result.converted_salary_deduction = Some(converted_deduction.to_string());
    result.tax_base = Some(tax_base.to_string());
    result.converted_tax = Some(converted_tax.to_string());
    result.income_tax = Some(tax.to_string());
    result.local_income_tax = Some((tax / 10).to_string());
    result.deferred_income_tax = Some(deferred.to_string());
    result.deferred_local_income_tax = Some((deferred / 10).to_string());
    result.withheld_income_tax = Some(withheld.to_string());
    result.withheld_local_income_tax = Some(local.to_string());
    result.cash_payout = Some((income - irp - withheld - local).to_string());
    result
}

#[derive(Debug, Serialize)]
pub struct PayoutLine {
    pub code: &'static str,
    pub debit: String,
    pub credit: String,
}

pub fn severance_payout_posting_amounts(tax: &SeveranceTaxResult) -> Option<Vec<PayoutLine>> {
    if tax.status != "CALCULATED" {
        return None;
    }
    let withheld = won(tax.withheld_income_tax.as_deref()?)?
        + won(tax.withheld_local_income_tax.as_deref()?)?;
    let mut lines = Vec::new();
    for (code, amount) in [
        ("5110", tax.retirement_income.clone()),
        ("2300", withheld.to_string()),
        ("2210", tax.cash_payout.clone()?),
        ("2220", tax.irp_transfer.clone()),
    ] {
        if amount != "0" {
            let (debit, credit) = if code == "5110" {
                (amount, "0".to_owned())
            } else {
                ("0".to_owned(), amount)
            };
            lines.push(PayoutLine {
                code,
                debit,
                credit,
            });
        }
    }
    Some(lines)
}

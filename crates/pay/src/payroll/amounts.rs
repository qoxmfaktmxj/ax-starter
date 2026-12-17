//! 급여 지급/공제 합계. 차액과 환급도 정수로 계산한다.
use super::{
    calculation::whole_won_salary,
    dto::{PayrollBenefit, PayrollFigures, PayrollItem, PayrollLine},
    input::PayrollAmount,
};
use ax_kernel::ApiProblem;
use ax_rules::payroll_tax::whole_won;
use axum::http::StatusCode;
use std::collections::HashSet;

pub(super) fn won(value: &str) -> Result<i128, ApiProblem> {
    value.parse().map_err(|_| ApiProblem::internal())
}

pub fn calculate_amounts(
    salary: Option<&str>,
    inputs: &[PayrollAmount],
    items: &[PayrollItem],
    benefits: &[PayrollBenefit],
    base_reason: &str,
) -> Result<PayrollFigures, ApiProblem> {
    let invalid = |code: &str, message: &str| {
        ApiProblem::new(StatusCode::UNPROCESSABLE_ENTITY, code, message)
    };
    let base = whole_won_salary(salary).ok_or_else(|| {
        invalid(
            "PAYROLL_SALARY",
            "사원관리에서 월 기본급을 원 단위로 등록하세요.",
        )
    })?;
    let mut amounts = vec![PayrollLine {
        code: "BASE".into(),
        name: "기본급".into(),
        kind: "earning".into(),
        amount: base.into(),
        reason: base_reason.into(),
        account_code: None,
    }];
    let mut applied = HashSet::new();
    for input in inputs {
        let item = items
            .iter()
            .find(|i| i.code == input.code)
            .filter(|_| applied.insert(&input.code))
            .ok_or_else(|| {
                invalid(
                    "PAYROLL_ITEM",
                    "사용 중인 지급/공제 항목을 중복 없이 선택하세요.",
                )
            })?;
        amounts.push(PayrollLine {
            code: input.code.clone(),
            name: item.name.clone(),
            kind: item.kind.clone(),
            amount: input.amount.clone(),
            reason: input.reason.clone(),
            account_code: None,
        });
    }
    for benefit in benefits {
        amounts.push(PayrollLine {
            code: format!("BENEFIT_{}", benefit.id),
            name: benefit.name.clone(),
            kind: benefit.kind.clone(),
            amount: benefit.amount.clone(),
            reason: "복리후생 승인 금액".into(),
            account_code: None,
        });
    }
    let (mut gross, mut deductions) = (0_i128, 0_i128);
    for line in &amounts {
        if line.kind == "earning" {
            gross += won(&line.amount)?
        } else {
            deductions += won(&line.amount)?
        }
    }
    if deductions > gross {
        return Err(invalid(
            "PAYROLL_DEDUCTION",
            "공제 합계는 지급 합계 이하여야 합니다.",
        ));
    }
    let net = gross - deductions;
    if ![gross, deductions.abs(), net]
        .iter()
        .all(|v| whole_won(&v.to_string(), 16))
    {
        return Err(invalid(
            "PAYROLL_AMOUNT_LIMIT",
            "급여 전표의 원 단위 금액 범위를 초과했습니다.",
        ));
    }
    Ok(PayrollFigures {
        amounts,
        gross: gross.to_string(),
        deductions: deductions.to_string(),
        net: net.to_string(),
    })
}

#![allow(clippy::unwrap_used)]
use ax_pay::payroll::{PayrollAmount, PayrollBenefit, PayrollItem, calculate_amounts};

fn catalog() -> Vec<PayrollItem> {
    [
        ("ADD", "수당", "earning"),
        ("COMPANY", "회사 공제", "companyDeduction"),
        ("TAX", "근로소득세", "statutoryDeduction"),
    ]
    .into_iter()
    .map(|(code, name, kind)| PayrollItem {
        code: code.into(),
        name: name.into(),
        kind: kind.into(),
        enabled: true,
        row_version: 1,
        account_code: None,
        non_taxable: None,
    })
    .collect()
}
fn line(code: &str, amount: &str) -> PayrollAmount {
    PayrollAmount {
        code: code.into(),
        amount: amount.into(),
        reason: "검증 자료".into(),
    }
}
const REASON: &str = "사원관리 월 기본급";

#[test]
fn adds_earnings_and_deductions_in_input_order() {
    let figures = calculate_amounts(
        Some("3200000.00"),
        &[
            line("ADD", "150000"),
            line("COMPANY", "12000"),
            line("TAX", "180000"),
        ],
        &catalog(),
        &[],
        REASON,
    )
    .unwrap();
    assert_eq!(
        (
            figures.gross.as_str(),
            figures.deductions.as_str(),
            figures.net.as_str()
        ),
        ("3350000", "192000", "3158000")
    );
    assert_eq!(figures.amounts[0].amount, "3200000");
    assert_eq!(
        figures
            .amounts
            .iter()
            .map(|v| v.code.as_str())
            .collect::<Vec<_>>(),
        ["BASE", "ADD", "COMPANY", "TAX"]
    );
}

#[test]
fn invalid_salary_duplicate_unknown_and_excessive_deductions() {
    let items = catalog();
    for (salary, inputs, code) in [
        (
            "100",
            vec![line("TAX", "1"), line("TAX", "1")],
            "PAYROLL_ITEM",
        ),
        ("100", vec![line("UNREGISTERED", "1")], "PAYROLL_ITEM"),
        ("100", vec![line("TAX", "101")], "PAYROLL_DEDUCTION"),
        ("100.01", vec![], "PAYROLL_SALARY"),
        (
            "100",
            vec![line("TAX", "-9999999999999999")],
            "PAYROLL_AMOUNT_LIMIT",
        ),
    ] {
        let error = calculate_amounts(Some(salary), &inputs, &items, &[], REASON).unwrap_err();
        assert_eq!(error.status, 422);
        assert_eq!(error.code, code);
    }
}

#[test]
fn applies_approved_benefits_once() {
    let benefits = [
        ("a", "지원금", "earning", "30"),
        ("b", "본인 부담", "companyDeduction", "10"),
    ]
    .map(|(id, name, kind, amount)| PayrollBenefit {
        id: id.into(),
        row_version: 2,
        name: name.into(),
        kind: kind.into(),
        amount: amount.into(),
    });
    let result = calculate_amounts(Some("100"), &[], &[], &benefits, REASON).unwrap();
    assert_eq!(
        (
            result.gross.as_str(),
            result.deductions.as_str(),
            result.net.as_str()
        ),
        ("130", "10", "120")
    );
    assert_eq!(
        result
            .amounts
            .iter()
            .map(|v| v.code.as_str())
            .collect::<Vec<_>>(),
        ["BASE", "BENEFIT_a", "BENEFIT_b"]
    );
}

#[test]
fn insurance_refunds_increase_net_without_losing_whole_won() {
    let result = calculate_amounts(
        Some("99999999999999.00"),
        &[line("TAX", "-9007199254740991")],
        &catalog(),
        &[],
        REASON,
    )
    .unwrap();
    assert_eq!(result.net, "9107199254740990");
}

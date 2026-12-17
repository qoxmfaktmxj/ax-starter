#![allow(clippy::unwrap_used)]
//! TS `tests/unit/finance-statements.test.ts`와 같은 기초/당기 금액을 대조한다.
use ax_finance::statements::{FinanceTrialRow, finance_statements};
use serde_json::{Value, json};

fn row(code: &str, kind: &str, opening: i64, debit: i64, credit: i64) -> FinanceTrialRow {
    let closing = opening + debit - credit;
    FinanceTrialRow {
        id: code.into(),
        code: code.into(),
        name: code.into(),
        account_type: kind.into(),
        opening_debit: opening.max(0).to_string(),
        opening_credit: (-opening).max(0).to_string(),
        debit: debit.to_string(),
        credit: credit.to_string(),
        closing_debit: closing.max(0).to_string(),
        closing_credit: (-closing).max(0).to_string(),
    }
}

fn statements(rows: &[FinanceTrialRow]) -> Value {
    serde_json::to_value(finance_statements(rows).unwrap()).unwrap()
}

#[test]
fn past_and_current_earnings_with_contra_balances() {
    let data = statements(&[
        row("1010", "ASSET", 1400, 520, 190),
        row("1080", "ASSET", 0, 0, 40),
        row("2010", "LIABILITY", 0, 0, 200),
        row("2020", "LIABILITY", 0, 10, 0),
        row("3010", "EQUITY", -1000, 0, 0),
        row("3020", "EQUITY", 0, 50, 0),
        row("4010", "INCOME", -500, 0, 300),
        row("4020", "INCOME", 0, 30, 0),
        row("5010", "EXPENSE", 100, 140, 0),
        row("5020", "EXPENSE", 0, 0, 20),
    ]);
    for (group, total) in [
        ("ASSET", "1690"),
        ("LIABILITY", "190"),
        ("EQUITY", "950"),
        ("INCOME", "270"),
        ("EXPENSE", "120"),
    ] {
        assert_eq!(data["groups"][group]["total"], total);
    }
    for (group, code, balance) in [("LIABILITY", "2020", "-10"), ("EQUITY", "3020", "-50")] {
        assert!(
            data["groups"][group]["accounts"]
                .as_array()
                .unwrap()
                .iter()
                .any(|a| a["code"] == code && a["balance"] == balance)
        );
    }
    assert_eq!(data["priorEarnings"], "400");
    assert_eq!(data["periodEarnings"], "150");
    assert_eq!(data["totalEquity"], "1500");
    assert_eq!(data["liabilitiesAndEquity"], "1690");
    assert_eq!(data["difference"], "0");
}

#[test]
fn empty_groups_and_prior_losses_without_period_movements() {
    let empty = json!({"accounts":[],"total":"0"});
    let blank = statements(&[]);
    for group in ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"] {
        assert_eq!(blank["groups"][group], empty);
    }
    let carried = statements(&[
        row("1010", "ASSET", 80, 20, 20),
        row("1050", "ASSET", 0, 4, 4),
        row("3010", "EQUITY", -100, 0, 0),
        row("5010", "EXPENSE", 20, 0, 0),
    ]);
    let assets = carried["groups"]["ASSET"]["accounts"].as_array().unwrap();
    assert_eq!(assets.len(), 1);
    assert_eq!(assets[0]["code"], "1010");
    assert_eq!(carried["groups"]["EXPENSE"], empty);
    assert_eq!(carried["priorEarnings"], "-20");
    assert_eq!(carried["periodEarnings"], "0");
    assert_eq!(carried["totalEquity"], "80");
    assert_eq!(carried["difference"], "0");
}

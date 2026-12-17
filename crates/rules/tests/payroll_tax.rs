#![allow(clippy::unwrap_used)]
use ax_rules::payroll_tax::{
    MEAL_ALLOWANCE_MONTHLY_LIMIT, PayrollTaxLine, local_income_tax, non_taxable_amount,
    payroll_journal_lines,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

fn check<T: Serialize>(result: Result<T, &str>, case: &Value) {
    match result {
        Ok(output) => assert_eq!(json!(output), case["output"], "{case}"),
        Err(error) => assert_eq!(error, case["error"], "{case}"),
    }
}

#[test]
fn taxes_meals_and_balanced_journals_match_ts() {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/payroll-tax.json")).unwrap();
    let local = vectors["local"].as_array().unwrap();
    assert_eq!(local.len(), 16);
    for v in local {
        check(local_income_tax(v["input"].as_str().unwrap()), v)
    }
    let meals = vectors["meals"].as_array().unwrap();
    assert_eq!(meals.len(), 8);
    assert_eq!(MEAL_ALLOWANCE_MONTHLY_LIMIT, 200000);
    for v in meals {
        let lines = Vec::<PayrollTaxLine>::deserialize(&v["lines"]).unwrap();
        check(
            non_taxable_amount(&lines, v["exempt"].as_bool().unwrap()),
            v,
        );
    }
    let journals = vectors["journals"].as_array().unwrap();
    assert_eq!(journals.len(), 13);
    for v in journals {
        let lines = Vec::<PayrollTaxLine>::deserialize(&v["lines"]).unwrap();
        check(payroll_journal_lines(&lines, v["net"].as_str().unwrap()), v);
    }
}

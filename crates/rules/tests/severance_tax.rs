#![allow(clippy::unwrap_used)]
use ax_rules::severance_tax::*;
use serde_json::{Value, json};

#[test]
fn tax_boundaries_months_and_journals_match_ts() {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/severance-tax.json")).unwrap();
    for row in vectors["years"].as_array().unwrap() {
        assert_eq!(
            service_year_deduction(row[0].as_i64().unwrap() as i32).to_string(),
            row[1]
        );
    }
    for row in vectors["deductions"].as_array().unwrap() {
        assert_eq!(
            converted_salary_deduction(i128::from(row[0].as_i64().unwrap())).to_string(),
            row[1]
        );
    }
    for row in vectors["rates"].as_array().unwrap() {
        assert_eq!(
            basic_income_tax(i128::from(row[0].as_i64().unwrap())).to_string(),
            row[1]
        );
    }
    for row in vectors["months"].as_array().unwrap() {
        let (from, to) = (row[0].as_str().unwrap(), row[1].as_str().unwrap());
        assert_eq!(json!(service_months(from, to, true)), row[2]);
        assert_eq!(json!(service_months(from, to, false)), row[3]);
    }
    let cases = vectors["cases"].as_array().unwrap();
    assert_eq!(cases.len(), 15);
    for row in cases {
        let input: SeveranceTaxInput = serde_json::from_value(row["input"].clone()).unwrap();
        let result = calculate_severance_tax(&input);
        assert_eq!(json!(result), row["result"]);
        assert_eq!(
            json!(severance_payout_posting_amounts(&result)),
            row["lines"]
        );
    }
}

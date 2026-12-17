#![allow(clippy::unwrap_used)]
use ax_kernel::command::digest;
use ax_pay::payroll::withholding::{
    WithholdingInputs, WithholdingQuery, WithholdingQuote, quote_withholding,
};
use ax_rules::payroll_tax::local_income_tax;
use serde_json::{Value, json};
use time::macros::date;

fn input(salary: i64, family_count: i32, eligible_children: i32, rate: i32) -> WithholdingInputs {
    WithholdingInputs {
        taxable_monthly: salary.to_string(),
        family_count,
        eligible_children,
        rate,
        regular_resident_main: true,
    }
}
fn quote(i: WithholdingInputs) -> WithholdingQuote {
    quote_withholding(date!(2026 - 03 - 01), &i).unwrap()
}

#[test]
fn official_table_matches_all_ts_rows() {
    let table: Value =
        serde_json::from_slice(include_bytes!("../data/withholding-table.json")).unwrap();
    assert_eq!(table.as_array().unwrap().len(), 647);
    assert_eq!(
        digest(&table),
        "2ff0a4281373f30d544b3bd041139786d73b691bab38180a315c8e2e8888abba"
    );
}

#[test]
fn child_credits_and_sources_change_on_payment_day() {
    let options = input(3500000, 4, 2, 100);
    let old = quote_withholding(date!(2026 - 02 - 28), &options).unwrap();
    assert_eq!(old.basis_tax, "49340");
    assert_eq!(old.child_credit, "29160");
    assert_eq!(old.income_tax, "20180");
    assert_eq!(old.effective_from, "2024-03-01");
    assert!(old.source_url.ends_with("_2024.03.01.xlsx"));
    assert_eq!(
        old.source_sha256,
        "ccb2607de97e64c4828396dec53fb90acf8dd9ed9cf6770d598aa9b83219ca53"
    );
    let current = quote_withholding(date!(2026 - 03 - 01), &options).unwrap();
    assert_eq!(current.basis_tax, "49340");
    assert_eq!(current.child_credit, "45830");
    assert_eq!(current.income_tax, "3510");
    assert_eq!(local_income_tax(&current.income_tax).unwrap(), "350");
    assert_eq!(current.effective_from, "2026-03-01");
    assert_eq!(
        current.source_sha256,
        "7b5acca8405fc40ddcc8524db65f067eb5eff267b5a8c2d1b2fde2c129490346"
    );
    assert!(current.source_url.ends_with("_2026.03.01.xlsx"));
    assert_eq!(
        quote_withholding(date!(2024 - 02 - 29), &options)
            .unwrap_err()
            .code,
        "WITHHOLDING_PERIOD"
    );
    assert_eq!(
        quote_withholding(date!(2024 - 03 - 01), &options)
            .unwrap()
            .income_tax,
        "20180"
    );
}

#[test]
fn table_and_marginal_boundaries() {
    for (salary, expected) in [
        (769999, "0"),
        (770000, "0"),
        (1059999, "0"),
        (1060000, "1040"),
        (9999999, "1503990"),
        (10000000, "1507400"),
        (10010000, "1535830"),
        (14000000, "2904400"),
        (28000000, "8118000"),
        (30000000, "8902000"),
        (45000000, "14902000"),
        (87000000, "32542000"),
        (88000000, "32992000"),
        (99999999999999, "44999993391990"),
    ] {
        assert_eq!(
            quote(input(salary, 1, 0, 100)).income_tax,
            expected,
            "{salary}"
        );
    }
}

#[test]
fn extra_family_credit_rate_and_small_tax() {
    for (family, expected) in [(10, "990840"), (11, "960840"), (12, "930840")] {
        assert_eq!(quote(input(10000000, family, 0, 100)).income_tax, expected);
    }
    let low = quote(input(1780000, 3, 1, 100));
    assert_eq!(low.basis_tax, "2230");
    assert_eq!(low.child_credit, "20830");
    assert_eq!(low.income_tax, "0");
    for (i, adjusted, income) in [
        (input(3500000, 4, 2, 80), "2800", "2800"),
        (input(3500000, 4, 2, 120), "4210", "4210"),
        (input(1060000, 1, 0, 80), "830", "0"),
        (input(1060000, 1, 0, 120), "1240", "1240"),
    ] {
        let result = quote(i);
        assert_eq!(result.adjusted_tax, adjusted);
        assert_eq!(result.income_tax, income);
    }
}

#[test]
fn only_strict_main_resident_inputs_are_accepted() {
    let raw = json!({"payDate":"2026-03-01","inputs":input(3500000,2,1,100)});
    assert!(WithholdingQuery::parse(&raw).is_ok());
    for (key, value) in [
        ("eligibleChildren", json!(2)),
        ("regularResidentMain", json!(false)),
        ("taxableMonthly", json!("1.99")),
        ("taxableMonthly", json!("001")),
        ("taxableMonthly", json!("100000000000000")),
        ("rate", json!(85)),
        ("extra", Value::Null),
    ] {
        let mut bad = raw.clone();
        bad["inputs"][key] = value;
        assert_eq!(
            WithholdingQuery::parse(&bad).unwrap_err().code,
            "VALIDATION"
        );
    }
}

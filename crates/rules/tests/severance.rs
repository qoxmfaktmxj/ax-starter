#![allow(clippy::unwrap_used)]
use ax_rules::severance::{SeveranceEvidence, calculate_severance, derive_severance_window};
use serde_json::{Value, json};

#[test]
fn windows_and_results_match_ts_including_source_digest_order() {
    let vectors: Value = serde_json::from_str(include_str!("fixtures/severance.json")).unwrap();
    for row in vectors["windows"].as_array().unwrap() {
        assert_eq!(
            json!(derive_severance_window(row["last"].as_str().unwrap())),
            row["window"]
        );
    }
    let rows = vectors["cases"].as_array().unwrap();
    assert!(rows.len() >= 40);
    for (index, row) in rows.iter().enumerate() {
        let input = &row["input"];
        let evidence: SeveranceEvidence =
            serde_json::from_value(input["evidence"].clone()).unwrap();
        let result = calculate_severance(
            input["hireDate"].as_str().unwrap(),
            input["lastEmploymentDate"].as_str().unwrap(),
            &evidence,
        );
        assert_eq!(json!(result), row["result"], "사례 {index}");
        assert_eq!(
            serde_json::to_string(&result).unwrap(),
            row["serialized"],
            "사례 {index}"
        );
    }
}

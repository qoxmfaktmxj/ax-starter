#![allow(clippy::unwrap_used)]
//! TS 판정과 정산 version에 쓰는 JSON.stringify 결과를 키 순서까지 대조한다.
use ax_kernel::command::stringify;
use ax_rules::work_regimes::{
    Assignment, Fact, Options, Resolution, calculate_work_regime_settlement,
    can_resolve_work_regime_facts, can_review_work_regime_facts, validate_work_regime,
    work_regime_month_end,
};
use serde::Deserialize;
use serde_json::Value;

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/work-regimes.json")).unwrap()
}

#[test]
fn month_end_keeps_the_original_day_anchor() {
    let vectors = fixture();
    let cases = vectors["monthEnd"].as_array().unwrap();
    assert!(!cases.is_empty());
    for case in cases {
        let from = case["from"].as_str().unwrap();
        let months = serde_json::from_value(case["months"].clone()).unwrap();
        assert_eq!(
            work_regime_month_end(from, months),
            case["output"],
            "{case}"
        );
    }
}

#[test]
fn validation_messages_and_order_match_ts() {
    let vectors = fixture();
    let cases = vectors["validate"].as_array().unwrap();
    assert!(!cases.is_empty());
    for (i, case) in cases.iter().enumerate() {
        let assignment = Assignment::deserialize(&case["assignment"]).unwrap();
        let issues = validate_work_regime(&assignment);
        assert_eq!(
            stringify(&serde_json::to_value(issues).unwrap()),
            case["serialized"],
            "validate {i}"
        );
    }
}

#[test]
fn settlement_hash_input_and_review_decisions_match_ts() {
    let vectors = fixture();
    let cases = vectors["settle"].as_array().unwrap();
    assert!(!cases.is_empty());
    let mut resolutions = 0;
    for (i, case) in cases.iter().enumerate() {
        let assignment = Assignment::deserialize(&case["assignment"]).unwrap();
        let facts = Vec::<Fact>::deserialize(&case["facts"]).unwrap();
        let options = Options::deserialize(&case["options"]).unwrap();
        let settlement = calculate_work_regime_settlement(&assignment, &facts, &options);
        assert_eq!(
            stringify(&serde_json::to_value(&settlement).unwrap()),
            case["serialized"],
            "settle {i}"
        );
        assert_eq!(
            can_review_work_regime_facts(&settlement),
            case["reviewable"],
            "review {i}"
        );
        for r in case["resolutions"].as_array().unwrap() {
            let accepted = Resolution::deserialize(&r["input"])
                .is_ok_and(|res| can_resolve_work_regime_facts(&settlement, &res));
            assert_eq!(accepted, r["output"], "resolution {i}: {r}");
            resolutions += 1;
        }
    }
    assert!(resolutions > 0);
}

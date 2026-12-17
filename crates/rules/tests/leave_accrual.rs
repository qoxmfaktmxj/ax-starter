#![allow(clippy::unwrap_used)]
use ax_kernel::command::stringify;
use ax_rules::leave_accrual::{Input, Kind, Month, Schedule, calculate, derive_window};
use serde::Deserialize;
use serde_json::{Value, json};

#[test]
fn grant_and_evidence_match_ts_including_digest_key_order() {
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("fixtures/leave-accrual.json")).unwrap();
    assert!(!vectors.is_empty());
    for (i, case) in vectors.iter().enumerate() {
        let input = Input::deserialize(&case["input"]).unwrap();
        assert_eq!(input.valid(), case["valid"], "contract {i}");
        assert_eq!(input.kind.as_str(), case["input"]["kind"]);
        assert_eq!(
            stringify(&serde_json::to_value(&input).unwrap()),
            stringify(&case["input"]),
            "digest input {i}"
        );
        assert_eq!(
            stringify(&serde_json::to_value(calculate(&input)).unwrap()),
            case["serialized"],
            "result {i}"
        );
    }
}

#[test]
fn assessment_months_follow_the_hire_day_across_leap_february() {
    let window = derive_window("2023-12-15", Kind::Annual, 1).unwrap();
    assert_eq!(window.assessment_months.len(), 12);
    assert_eq!(window.assessment_months[2].period_start, "2024-02-15");
    assert_eq!(window.assessment_months[2].period_end, "2024-03-14");
    assert_eq!(window.valid_from, "2024-12-15");
    assert_eq!(window.valid_through, "2025-12-14");
    assert!(derive_window("2024-02-29", Kind::FirstYearMonthly, 1).is_none());
    assert!(derive_window("2026-03-10", Kind::FirstYearMonthly, 12).is_none());
}

#[test]
fn strict_schedule_and_month_require_optional_fields_to_be_non_null() {
    for schedule in [
        json!({"kind":"UNKNOWN", "standardDailyMinutes":480}),
        json!({"kind":"FULL_TIME", "standardDailyMinutes":481}),
        json!({"kind":"PART_TIME", "scheduledMinutes4Weeks":0, "referenceMinutes4Weeks":9600}),
        json!({"kind":"PART_TIME", "scheduledMinutes4Weeks":3600, "referenceMinutes4Weeks":40321}),
    ] {
        assert!(
            !Schedule::deserialize(&schedule).is_ok_and(|s| s.valid()),
            "{schedule}"
        );
    }
    let mut month = json!({
        "periodStart":"2025-02-01", "periodEnd":"2025-02-28",
        "scheduledDays":20, "attendedDays":19, "deemedDays":1,
        "confirmedAbsentDays":0, "unconfirmedDays":0,
        "deemedEvidence":[{"kind":"WORK_INJURY", "days":1, "reference":"\u{feff} HR-01  "}]
    });
    let parsed = Month::deserialize(&month).unwrap();
    assert!(parsed.valid());
    assert_eq!(
        serde_json::to_value(parsed).unwrap()["deemedEvidence"][0]["reference"],
        "HR-01"
    );
    month["deemedEvidence"][0]["reference"] = json!("𐀀".repeat(160));
    assert!(Month::deserialize(&month).unwrap().valid());
    month["deemedEvidence"][0]["reference"] = json!("𐀀".repeat(161));
    assert!(!Month::deserialize(&month).unwrap().valid());
    month["deemedEvidence"][0]["startedOn"] = Value::Null;
    assert!(Month::deserialize(&month).is_err());
    month["deemedEvidence"] = Value::Null;
    assert!(Month::deserialize(&month).is_err());
    month["deemedEvidence"] = json!([]);
    month["extra"] = json!(false);
    assert!(Month::deserialize(&month).is_err());
}

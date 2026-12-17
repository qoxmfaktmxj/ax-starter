#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/attendance.test.ts`의 사례와 `scripts/rule-vectors.mjs attendance` 벡터.

use ax_rules::attendance::{
    AttendanceState, PunchKind, Timed, business_date, day_bounds, format_instant, next_punches,
    parse_instant, state_after, summarize_day,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Event {
    at: String,
    kind: PunchKind,
}

impl Timed for Event {
    fn at(&self) -> &str {
        &self.at
    }
    fn kind(&self) -> PunchKind {
        self.kind
    }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/attendance.json")).unwrap()
}

fn start() -> i64 {
    day_bounds("2026-12-07").unwrap().0
}

fn event(minutes: f64, kind: PunchKind) -> Event {
    #[allow(clippy::cast_possible_truncation)]
    let at = start() + (minutes * 60_000.0) as i64;
    Event {
        at: format_instant(at),
        kind,
    }
}

fn at(minutes: i64) -> i64 {
    start() + minutes * 60_000
}

#[test]
fn minute_precision_in_legacy_settlements_matches_js_dates() {
    assert_eq!(
        parse_instant("2025-11-03T09:00+09:00"),
        parse_instant("2025-11-03T00:00:00Z")
    );
    assert_eq!(
        parse_instant("2025-11-03T00:00Z"),
        parse_instant("2025-11-03T00:00:00Z")
    );
    assert_eq!(parse_instant("2025-11-03T00:60Z"), None);
}

#[test]
fn breaks_are_excluded_and_reentry_is_summed() {
    use PunchKind::{Break, In, Out, Resume};
    let events = [
        event(540.0, In),
        event(720.75, Break),
        event(751.25, Resume),
        event(960.0, Out),
        event(970.0, In),
        event(980.0, Out),
    ];
    let summary = summarize_day(start(), at(1000), None, &events);
    assert_eq!(summary.worked_minutes, 399);
    assert_eq!(summary.state, AttendanceState::Off);
}

#[test]
fn night_work_splits_at_seoul_midnight() {
    use PunchKind::{Break, In, Out, Resume};
    assert_eq!(format_instant(start()), "2026-12-06T15:00:00.000Z");
    assert_eq!(business_date(start()), "2026-12-07");
    let summary = summarize_day(
        start(),
        at(75),
        Some(In),
        &[event(30.0, Break), event(60.0, Resume)],
    );
    assert!(summary.carried_in);
    assert_eq!(summary.worked_minutes, 45);
    assert_eq!(summary.state, AttendanceState::Working);
    assert_eq!(
        summarize_day(start(), at(40), Some(Break), &[event(30.0, Out)]).worked_minutes,
        0
    );
}

#[test]
fn sub_minute_time_accumulates() {
    use PunchKind::{In, Out};
    let events = [
        event(1.0, In),
        event(1.6, Out),
        event(2.0, In),
        event(2.6, Out),
    ];
    assert_eq!(
        summarize_day(start(), at(5), None, &events).worked_minutes,
        1
    );
    assert_eq!(next_punches(AttendanceState::Off), [In]);
}

#[test]
fn state_rules_match_ts_vectors() {
    let fixture = fixture();
    for case in fixture["stateAfter"].as_array().unwrap() {
        let kind = case["kind"].as_str().map(|k| PunchKind::parse(k).unwrap());
        assert_eq!(json!(state_after(kind)), case["state"], "{case}");
    }
    for state in [
        AttendanceState::Off,
        AttendanceState::Working,
        AttendanceState::Break,
    ] {
        let key = json!(state);
        assert_eq!(
            json!(next_punches(state)),
            fixture["nextPunches"][key.as_str().unwrap()]
        );
    }
}

#[test]
fn day_bounds_match_ts_vectors() {
    for case in fixture()["dayBounds"].as_array().unwrap() {
        let (start, end) = day_bounds(case["day"].as_str().unwrap()).unwrap();
        assert_eq!(format_instant(start), case["start"].as_str().unwrap());
        assert_eq!(format_instant(end), case["end"].as_str().unwrap());
    }
    assert_eq!(day_bounds("2026-13-01"), None);
}

#[test]
fn summaries_match_ts_vectors() {
    for case in fixture()["summaries"].as_array().unwrap() {
        let events: Vec<Event> = serde_json::from_value(case["events"].clone()).unwrap();
        let prior = case["prior"].as_str().map(|k| PunchKind::parse(k).unwrap());
        let start = parse_instant(case["start"].as_str().unwrap()).unwrap();
        let until = parse_instant(case["until"].as_str().unwrap()).unwrap();
        let summary = summarize_day(start, until, prior, &events);
        let expected: Value = serde_json::from_str(case["serialized"].as_str().unwrap()).unwrap();
        assert_eq!(
            json!({
                "workedMinutes": summary.worked_minutes,
                "state": summary.state,
                "events": case["events"],
                "carriedIn": summary.carried_in,
            }),
            expected,
            "{case}"
        );
    }
}

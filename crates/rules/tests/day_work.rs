#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/day-work.test.ts`의 사례와 `scripts/rule-vectors.mjs day-work` 벡터.
//! 직렬화 결과는 TS `JSON.stringify` 바이트와 같아야 한다(키 순서 포함).

use ax_rules::{
    attendance::{PunchKind, parse_instant},
    day_work::{
        DayStatus, Plan, PriorShift, WorkDay, WorkEvent, WorkRegimeDay, apply_calendar_days,
        assign_shift_dates, compare_day, is_overnight, month_end, plan_clock, plan_minutes,
        shift_day, totals, week_start, worked_intervals,
    },
};
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("fixtures/day-work.json")).unwrap()
}

fn from<T: serde::de::DeserializeOwned>(value: &Value) -> T {
    serde_json::from_value(value.clone()).unwrap()
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap()
}

fn day_plan() -> Plan {
    from(&json!({
        "from": "2026-11-30", "to": "2026-11-30", "weekdays": [1, 2, 3, 4, 5], "daysOff": [],
        "start": "09:00", "end": "18:00", "breakStart": "12:00", "breakEnd": "13:00",
    }))
}

fn now() -> i64 {
    parse_instant("2026-12-01T00:00:00+09:00").unwrap()
}

fn event(at: &str, kind: PunchKind) -> WorkEvent {
    WorkEvent {
        at: at.to_owned(),
        kind,
        corrected: false,
    }
}

#[test]
fn late_day_shift_is_480_planned_and_worked() {
    let events: Vec<WorkEvent> = [
        ("09:10", PunchKind::In),
        ("12:00", PunchKind::Break),
        ("13:00", PunchKind::Resume),
        ("18:10", PunchKind::Out),
    ]
    .into_iter()
    .map(|(clock, kind)| {
        let ms = parse_instant(&format!("2026-11-30T{clock}:00+09:00")).unwrap();
        event(&ax_rules::attendance::format_instant(ms), kind)
    })
    .collect();
    let first = events[0].at.clone();
    let last = events[3].at.clone();
    let day = compare_day("2026-11-30", Some(day_plan()), events, None, now(), None);
    assert_eq!(day.planned, 480);
    assert_eq!(day.status, DayStatus::Complete);
    assert_eq!(day.worked_ms, 480 * 60_000);
    assert_eq!(day.first.as_deref(), Some(first.as_str()));
    assert_eq!(day.last.as_deref(), Some(last.as_str()));
    assert_eq!(
        serde_json::to_value(totals(&[day])).unwrap(),
        json!({ "planned": 480, "worked": 480, "issues": 0 })
    );
}

#[test]
fn missing_out_is_not_estimated() {
    let open = compare_day(
        "2026-11-30",
        Some(day_plan()),
        vec![event("2026-11-30T09:00:00+09:00", PunchKind::In)],
        None,
        now(),
        None,
    );
    assert_eq!((open.status, open.worked_ms), (DayStatus::Open, 0));
    let carried = compare_day("2026-11-29", None, vec![], Some(PunchKind::In), now(), None);
    assert_eq!(
        (carried.status, carried.worked_ms),
        (DayStatus::Unassigned, 0)
    );
}

#[test]
fn missing_unassigned_rest_and_week_month_bounds() {
    let status =
        |plan: Option<Plan>| compare_day("2026-11-30", plan, vec![], None, now(), None).status;
    assert_eq!(status(Some(day_plan())), DayStatus::Missing);
    assert_eq!(status(None), DayStatus::Unassigned);
    let mut off = day_plan();
    off.days_off = vec!["2026-11-30".to_owned()];
    assert_eq!(status(Some(off)), DayStatus::Rest);
    assert_eq!(week_start("2027-01-01"), "2026-12-28");
    assert_eq!(month_end("2024-02-01"), "2024-02-29");
}

#[test]
fn dates_match_ts_vectors() {
    let fixture = fixture();
    for case in fixture["shiftDay"].as_array().unwrap() {
        let delta = case["delta"].as_i64().unwrap();
        assert_eq!(
            shift_day(text(&case["day"]), delta),
            text(&case["result"]),
            "{case}"
        );
    }
    for case in fixture["weekStart"].as_array().unwrap() {
        assert_eq!(
            week_start(text(&case["day"])),
            text(&case["result"]),
            "{case}"
        );
    }
    for case in fixture["monthEnd"].as_array().unwrap() {
        assert_eq!(
            month_end(text(&case["day"])),
            text(&case["result"]),
            "{case}"
        );
    }
    for case in fixture["planClock"].as_array().unwrap() {
        let offset = case["offset"].as_u64().map(|o| u8::try_from(o).unwrap());
        assert_eq!(
            plan_clock(text(&case["clock"]), offset),
            case["result"].as_i64().unwrap(),
            "{case}"
        );
    }
}

#[test]
fn plans_match_ts_vectors() {
    for case in fixture()["plans"].as_array().unwrap() {
        let plan: Plan = from(&case["plan"]);
        assert_eq!(serde_json::to_value(&plan).unwrap(), case["plan"]);
        assert_eq!(
            plan_minutes(&plan),
            case["minutes"].as_i64().unwrap(),
            "{case}"
        );
        assert_eq!(
            is_overnight(Some(&plan)),
            case["overnight"].as_bool().unwrap()
        );
    }
    assert!(!is_overnight(None));
}

#[test]
fn intervals_match_ts_vectors() {
    for case in fixture()["intervals"].as_array().unwrap() {
        let events: Vec<WorkEvent> = from(&case["events"]);
        assert_eq!(
            serde_json::to_value(worked_intervals(&events)).unwrap(),
            case["result"],
            "{case}"
        );
    }
}

#[test]
fn compare_day_matches_ts_bytes() {
    for case in fixture()["compare"].as_array().unwrap() {
        let plan: Option<Plan> = from(&case["plan"]);
        let regime: Option<WorkRegimeDay> = from(&case["regime"]);
        let prior = case["prior"].as_str().map(|k| PunchKind::parse(k).unwrap());
        let now = parse_instant(text(&case["now"])).unwrap();
        let day = compare_day(
            text(&case["date"]),
            plan,
            from(&case["events"]),
            prior,
            now,
            regime,
        );
        assert_eq!(
            serde_json::to_string(&day).unwrap(),
            text(&case["serialized"]),
            "{case}"
        );
    }
}

#[test]
fn calendar_days_and_totals_match_ts_bytes() {
    for case in fixture()["groups"].as_array().unwrap() {
        let mut days: Vec<WorkDay> = from(&case["days"]);
        let keep: Vec<usize> = from(&case["keep"]);
        apply_calendar_days(&mut days, |index| keep.contains(&index));
        assert_eq!(
            serde_json::to_string(&days).unwrap(),
            text(&case["serialized"]),
            "{case}"
        );
        assert_eq!(
            serde_json::to_string(&totals(&days)).unwrap(),
            text(&case["totals"])
        );
    }
}

#[test]
fn shift_dates_match_ts_vectors() {
    for case in fixture()["shifts"].as_array().unwrap() {
        let events: Vec<(String, PunchKind)> = case["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| (text(&e["at"]).to_owned(), from(&e["kind"])))
            .collect();
        let prior: PriorShift = from(&case["prior"]);
        let overnights: Vec<String> = from(&case["overnights"]);
        let dates = assign_shift_dates(&events, &prior, |d| overnights.iter().any(|o| o == d));
        assert_eq!(json!(dates), case["dates"], "{case}");
    }
}

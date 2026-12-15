#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/leave.test.ts`와 `tests/unit/overnight-shift.test.ts`의 승인 휴가 반영 사례.

use ax_rules::{
    attendance::{PunchKind, format_instant, parse_instant},
    day_work::{DayStatus, LeaveSegment, Plan, WorkEvent, compare_day, totals},
};
use ax_time::leave::{
    calculation::{leave_segments, overlap, segment_minutes},
    settlement::reflect_approved_leave,
};
use serde_json::{Value, json};

const MINUTE: i64 = 60_000;

fn plan(value: Value) -> Plan {
    serde_json::from_value(value).unwrap()
}

fn segment(start: i64, end: i64) -> LeaveSegment {
    LeaveSegment { start, end }
}

#[test]
fn breaks_split_planned_leave_and_full_leave_marks_the_day() {
    let date = "2024-02-12";
    let plan = plan(json!({
        "from": date, "to": "2024-02-13", "weekdays": [1, 2], "daysOff": ["2024-02-13"],
        "start": "09:00", "end": "18:00", "breakStart": "12:00", "breakEnd": "13:00",
    }));
    let part = leave_segments(Some(&plan), date, "11:30", "13:30", 0, 0);
    assert_eq!(part, [segment(690, 720), segment(780, 810)]);
    assert_eq!(segment_minutes(&part), 60);
    assert!(leave_segments(Some(&plan), "2024-02-13", "09:00", "18:00", 0, 0).is_empty());
    let now = parse_instant("2024-03-01T08:00:00Z").unwrap();
    let mut day = compare_day(date, Some(plan.clone()), vec![], None, now, None);
    assert_eq!(
        serde_json::to_value(totals(std::slice::from_ref(&day))).unwrap(),
        json!({ "planned": 480, "worked": 0, "issues": 1 })
    );
    reflect_approved_leave(&mut day, &part);
    assert_eq!(
        serde_json::to_value(totals(std::slice::from_ref(&day))).unwrap(),
        json!({ "leaveMinutes": 60, "planned": 480, "worked": 0, "issues": 1 })
    );
    let full = leave_segments(Some(&plan), date, "08:30", "19:00", 0, 0);
    reflect_approved_leave(&mut day, &full);
    assert_eq!(day.status, DayStatus::Leave);
    assert_eq!(
        serde_json::to_value(totals(std::slice::from_ref(&day))).unwrap(),
        json!({ "leaveMinutes": 480, "planned": 480, "worked": 0, "issues": 0 })
    );
}

#[test]
fn leave_over_planned_break_counts_only_work_time() {
    let (date, next) = ("2026-12-07", "2026-12-08");
    let plan = plan(json!({
        "from": date, "to": next, "weekdays": [1, 2, 3, 4, 5, 6, 7], "daysOff": [],
        "start": "21:00", "end": "06:00", "endDayOffset": 1,
        "breakStart": "01:00", "breakStartDayOffset": 1, "breakEnd": "02:00", "breakEndDayOffset": 1,
    }));
    let segments = leave_segments(Some(&plan), date, "00:30", "02:30", 1, 1);
    assert_eq!(segments, [segment(1470, 1500), segment(1560, 1590)]);
    assert_eq!(segment_minutes(&segments), 60);
    let at = |day: &str, clock: &str| {
        format_instant(parse_instant(&format!("{day}T{clock}:00+09:00")).unwrap())
    };
    let events = [
        (date, "21:00", PunchKind::In),
        (next, "00:30", PunchKind::Break),
        (next, "02:30", PunchKind::Resume),
        (next, "06:00", PunchKind::Out),
    ]
    .map(|(day, clock, kind)| WorkEvent {
        at: at(day, clock),
        kind,
        corrected: false,
    });
    let now = parse_instant(&format!("{next}T07:00:00+09:00")).unwrap();
    let mut day = compare_day(date, Some(plan), events.to_vec(), None, now, None);
    reflect_approved_leave(&mut day, &segments);
    assert_eq!(day.planned, 480);
    assert_eq!(day.leave_minutes, Some(60));
    assert_eq!(day.worked_ms, 420 * MINUTE);
    assert_eq!(day.night_worked_ms, Some(360 * MINUTE));
}

#[test]
fn reflect_keeps_empty_segments_when_nothing_overlaps() {
    let plan = plan(json!({
        "from": "2024-02-12", "to": "2024-02-12", "weekdays": [1], "daysOff": [],
        "start": "09:00", "end": "18:00", "breakStart": null, "breakEnd": null,
    }));
    let now = parse_instant("2024-03-01T08:00:00Z").unwrap();
    let mut day = compare_day("2024-02-12", Some(plan), vec![], None, now, None);
    reflect_approved_leave(&mut day, &[segment(0, 60)]);
    assert_eq!(day.approved_absence_segments, Some(vec![]));
    assert_eq!(day.leave_minutes, None);
    let text = serde_json::to_string(&day).unwrap();
    assert!(
        text.ends_with(r#""events":[],"approvedAbsenceSegments":[]}"#),
        "{text}"
    );
}

#[test]
fn overlap_detects_shared_minutes_only() {
    assert!(overlap(&[segment(0, 10)], &[segment(9, 20)]));
    assert!(!overlap(&[segment(0, 10)], &[segment(10, 20)]));
    assert!(!overlap(&[], &[segment(0, 10)]));
}

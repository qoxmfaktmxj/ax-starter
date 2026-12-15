#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `tests/unit/overnight-shift.test.ts`의 집계와 교대 귀속 사례. 근무표 입력 검증(`planFields`, `workCommand`)은
//! 근무 정정 API와 함께 옮긴다. 승인 휴가 반영 사례는 `crates/time/tests/leave_calculation.rs`에 있다.

use ax_rules::{
    attendance::{PunchKind, format_instant, parse_instant},
    day_work::{
        DayStatus, Plan, PriorShift, WorkEvent, apply_calendar_days, assign_shift_dates,
        compare_day, plan_minutes, totals,
    },
};
use serde_json::{Value, json};

const MINUTE: i64 = 60_000;

fn at(day: &str, clock: &str) -> String {
    format_instant(parse_instant(&format!("{day}T{clock}:00+09:00")).unwrap())
}

fn ms(day: &str, clock: &str) -> i64 {
    parse_instant(&format!("{day}T{clock}:00+09:00")).unwrap()
}

fn events(rows: &[(&str, &str, PunchKind)]) -> Vec<WorkEvent> {
    rows.iter()
        .map(|(day, clock, kind)| WorkEvent {
            at: at(day, clock),
            kind: *kind,
            corrected: false,
        })
        .collect()
}

fn night(from: &str, to: &str, more: Value) -> Plan {
    let mut plan = json!({
        "from": from, "to": to, "weekdays": [1, 2, 3, 4, 5, 6, 7], "daysOff": [],
        "start": "21:00", "end": "06:00", "endDayOffset": 1,
        "breakStart": "00:30", "breakStartDayOffset": 1, "breakEnd": "01:30", "breakEndDayOffset": 1,
    });
    for (key, value) in more.as_object().unwrap() {
        plan[key] = value.clone();
    }
    serde_json::from_value(plan).unwrap()
}

#[test]
fn overnight_plan_is_480_minutes() {
    assert_eq!(
        plan_minutes(&night("2026-12-01", "2026-12-31", json!({}))),
        480
    );
}

#[test]
fn shift_21_to_06_splits_calendar_days() {
    use PunchKind::{Break, In, Out, Resume};
    let (date, next) = ("2026-12-01", "2026-12-02");
    let shift = events(&[
        (date, "21:00", In),
        (next, "00:30", Break),
        (next, "01:30", Resume),
        (next, "06:00", Out),
    ]);
    let now = ms(next, "07:00");
    let day = compare_day(
        date,
        Some(night(date, next, json!({}))),
        shift,
        None,
        now,
        None,
    );
    assert_eq!(day.planned, 480);
    assert_eq!(day.worked_ms, 480 * MINUTE);
    assert_eq!(day.night_worked_ms, Some(420 * MINUTE));
    assert_eq!(day.status, DayStatus::Complete);
    let following = compare_day(
        next,
        Some(night(date, next, json!({}))),
        vec![],
        None,
        now,
        None,
    );
    assert_eq!(following.status, DayStatus::Planned);
    let mut days = [day, following];
    apply_calendar_days(&mut days, |_| false);
    assert_eq!(days[0].calendar_worked_ms, Some(180 * MINUTE));
    assert_eq!(days[0].calendar_night_worked_ms, Some(120 * MINUTE));
    assert_eq!(days[0].source_work_dates, Some(vec![date.to_owned()]));
    assert_eq!(days[1].worked_ms, 0);
    assert_eq!(days[1].calendar_worked_ms, Some(300 * MINUTE));
    assert_eq!(days[1].calendar_night_worked_ms, Some(300 * MINUTE));
    assert_eq!(days[1].source_work_dates, Some(vec![date.to_owned()]));
}

#[test]
fn new_year_shift_is_open_until_out_and_splits_by_year() {
    use PunchKind::{Break, In, Out, Resume};
    let (date, next) = ("2026-12-31", "2027-01-01");
    let plan = night(
        date,
        next,
        json!({ "start": "22:00", "breakStart": "02:00", "breakEnd": "02:30" }),
    );
    let opened = compare_day(
        date,
        Some(plan.clone()),
        events(&[(date, "22:00", In)]),
        None,
        ms(next, "03:00"),
        None,
    );
    assert_eq!(opened.status, DayStatus::Open);
    assert_eq!(totals(&[opened]).issues, 1);
    let shift = events(&[
        (date, "22:00", In),
        (next, "02:00", Break),
        (next, "02:30", Resume),
        (next, "06:00", Out),
    ]);
    let done = compare_day(
        date,
        Some(plan.clone()),
        shift,
        None,
        ms(next, "07:00"),
        None,
    );
    let new_year = compare_day(next, Some(plan), vec![], None, ms(next, "07:00"), None);
    let mut days = [done, new_year];
    apply_calendar_days(&mut days, |_| false);
    assert_eq!(days[0].worked_ms, 450 * MINUTE);
    let december = totals(&days[..1]);
    assert_eq!(december.worked, 450);
    assert_eq!(december.calendar_worked_minutes, Some(120));
    assert_eq!(december.night_worked_minutes, Some(450));
    assert_eq!(december.calendar_night_worked_minutes, Some(120));
    let january = totals(&days[1..]);
    assert_eq!(january.worked, 0);
    assert_eq!(january.calendar_worked_minutes, Some(330));
    assert_eq!(january.calendar_night_worked_minutes, Some(330));
}

#[test]
fn next_day_punches_follow_overnight_plans() {
    use PunchKind::{In, Out};
    let rows: Vec<(String, PunchKind)> = events(&[
        ("2026-12-01", "21:00", In),
        ("2026-12-02", "06:00", Out),
        ("2026-12-02", "21:00", In),
    ])
    .into_iter()
    .map(|e| (e.at, e.kind))
    .collect();
    let prior = PriorShift::default();
    assert_eq!(
        assign_shift_dates(&rows, &prior, |_| true),
        ["2026-12-01", "2026-12-01", "2026-12-02"]
    );
    assert_eq!(
        assign_shift_dates(&rows, &prior, |_| false),
        ["2026-12-01", "2026-12-02", "2026-12-02"]
    );
}

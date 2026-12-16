//! 근무표와 하루 근무 판정. TS `packages/core/day-work.ts`와 `packages/contracts/day-work.ts`의 타입.
//!
//! 날짜는 `YYYY-MM-DD` 문자열, 시각은 Unix 밀리초다. 직렬화 키 순서는 TS가 만드는 객체의 키 순서와 같다
//! (`compareDay` 결과 뒤에 `calendar`, `reflectApprovedLeave`, `applyCalendarDays`가 붙이는 순서).

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use time::Duration;
use utoipa::ToSchema;

use ax_kernel::time::iso_date;

use crate::attendance::{
    AttendanceState, PunchKind, business_date, day_bounds, parse_date, parse_instant, state_after,
};

// 근무표(TS `Plan` = `planFields` 출력). 익일 표시는 값이 있을 때만 직렬화한다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub from: String,
    pub to: String,
    pub weekdays: Vec<u8>,
    #[schema(required = false)]
    pub days_off: Vec<String>,
    pub start: String,
    pub end: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub end_day_offset: Option<u8>,
    #[schema(required = true)]
    pub break_start: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub break_start_day_offset: Option<u8>,
    #[schema(required = true)]
    pub break_end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub break_end_day_offset: Option<u8>,
}

// 조직 근무 달력 항목(TS `WorkCalendarMark`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkCalendarMark {
    pub kind: String,
    pub name: String,
}

// 근로시간제 배정 요약(TS `WorkRegimeDay`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkRegimeDay {
    pub assignment_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub standard_day_minutes: Option<i64>,
}

// 근무일 0시부터의 분 구간(TS `LeaveSegment`). 익일 시각은 1440 이상이다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct LeaveSegment {
    pub start: i64,
    pub end: i64,
}

// 하루 판정에 쓰는 타각(TS `WorkDay["events"]` 원소).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct WorkEvent {
    pub at: String,
    pub kind: PunchKind,
    pub corrected: bool,
}

impl crate::attendance::Timed for WorkEvent {
    fn at(&self) -> &str {
        &self.at
    }
    fn kind(&self) -> PunchKind {
        self.kind
    }
}

// TS `DayStatus`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum DayStatus {
    Unassigned,
    Rest,
    Planned,
    Missing,
    Leave,
    Open,
    Unscheduled,
    Review,
    Complete,
}

// 하루 근무(TS `WorkDay`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkDay {
    pub date: String,
    #[schema(required = true)]
    pub plan: Option<Plan>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub regime: Option<WorkRegimeDay>,
    pub scheduled: bool,
    pub planned: i64,
    pub worked_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub night_worked_ms: Option<i64>,
    #[schema(required = true)]
    pub first: Option<String>,
    #[schema(required = true)]
    pub last: Option<String>,
    pub status: DayStatus,
    pub events: Vec<WorkEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub calendar: Option<WorkCalendarMark>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub approved_absence_segments: Option<Vec<LeaveSegment>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub leave_minutes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub calendar_worked_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub calendar_night_worked_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub source_work_dates: Option<Vec<String>>,
}

// 기간 합계(TS `WorkTotals`). 키 순서는 TS `totals`가 만드는 순서다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkTotals {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub leave_minutes: Option<i64>,
    pub planned: i64,
    pub worked: i64,
    pub issues: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub night_worked_minutes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub calendar_worked_minutes: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub calendar_night_worked_minutes: Option<i64>,
}

const HOUR: i64 = 3_600_000;

/// TS `shiftDay`. 형식이 다른 날짜는 그대로 돌려준다(TS는 RangeError).
pub fn shift_day(day: &str, delta: i64) -> String {
    parse_date(day)
        .and_then(|date| date.checked_add(Duration::days(delta)))
        .map_or_else(|| day.to_owned(), iso_date)
}

/// `new Date(day + "T00:00:00Z").getUTCDay()`(일요일 0).
pub fn weekday(day: &str) -> u8 {
    parse_date(day).map_or(0, |date| date.weekday().number_days_from_sunday())
}

/// 월요일 1 .. 일요일 7(`getUTCDay() || 7`).
pub fn iso_weekday(day: &str) -> u8 {
    match weekday(day) {
        0 => 7,
        other => other,
    }
}

/// TS `weekStart`: 그 주 월요일.
pub fn week_start(day: &str) -> String {
    shift_day(day, -i64::from((weekday(day) + 6) % 7))
}

/// TS `monthEnd`: 그 달 마지막 날.
pub fn month_end(day: &str) -> String {
    let Some(first) = day
        .get(..7)
        .and_then(|month| parse_date(&format!("{month}-01")))
    else {
        return day.to_owned();
    };
    iso_date(
        first
            .replace_day(first.month().length(first.year()))
            .unwrap_or(first),
    )
}

/// TS `planClock`: 근무일 0시부터의 분(`HH:MM`, 익일이면 1440을 더한다).
pub fn plan_clock(clock: &str, day_offset: Option<u8>) -> i64 {
    let part = |range: std::ops::Range<usize>| {
        clock
            .get(range)
            .and_then(|text| text.parse::<i64>().ok())
            .unwrap_or(0)
    };
    i64::from(day_offset.unwrap_or(0)) * 1440 + part(0..2) * 60 + part(3..clock.len())
}

/// TS `isOvernight`.
pub fn is_overnight(plan: Option<&Plan>) -> bool {
    plan.is_some_and(|plan| plan.end_day_offset == Some(1))
}

/// TS `planMinutes`: 근무 시간에서 휴게를 뺀 분.
pub fn plan_minutes(plan: &Plan) -> i64 {
    let rest = match (&plan.break_start, &plan.break_end) {
        (Some(start), Some(end)) if !start.is_empty() && !end.is_empty() => {
            plan_clock(end, plan.break_end_day_offset)
                - plan_clock(start, plan.break_start_day_offset)
        }
        _ => 0,
    };
    plan_clock(&plan.end, plan.end_day_offset) - plan_clock(&plan.start, None) - rest
}

/// 실근로 구간(Unix 밀리초).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Interval {
    pub start: i64,
    pub end: i64,
}

/// TS `workedIntervals`: 출근/복귀부터 휴게/퇴근까지. 닫히지 않은 구간은 넣지 않는다.
pub fn worked_intervals(events: &[WorkEvent]) -> Vec<Interval> {
    let mut intervals = Vec::new();
    let mut opened: Option<i64> = None;
    for event in events {
        let at = parse_instant(&event.at).unwrap_or_default();
        if let Some(start) = opened
            && matches!(event.kind, PunchKind::Out | PunchKind::Break)
        {
            intervals.push(Interval { start, end: at });
        }
        opened = (state_after(Some(event.kind)) == AttendanceState::Working).then_some(at);
    }
    intervals
}

#[derive(Default, Clone, Copy)]
struct Share {
    worked_ms: i64,
    night_ms: i64,
}

/// TS `calendarShares`: 구간을 서울 달력일로 나누고 날짜마다 22:00~06:00 해당분을 함께 구한다.
fn calendar_shares(intervals: &[Interval]) -> BTreeMap<String, Share> {
    let mut shares: BTreeMap<String, Share> = BTreeMap::new();
    for interval in intervals {
        let mut cursor = interval.start;
        while cursor < interval.end {
            let date = business_date(cursor);
            let Some((start, end)) = day_bounds(&date) else {
                break;
            };
            let until = interval.end.min(end);
            let overlap = |from: i64, to: i64| (until.min(to) - cursor.max(from)).max(0);
            let share = shares.entry(date).or_default();
            share.worked_ms += until - cursor;
            share.night_ms += overlap(start, start + 6 * HOUR) + overlap(start + 22 * HOUR, end);
            cursor = until;
        }
    }
    shares
}

fn night_ms(intervals: &[Interval]) -> i64 {
    calendar_shares(intervals)
        .values()
        .map(|share| share.night_ms)
        .sum()
}

/// 교대 귀속에 쓰는 직전 타각.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct PriorShift {
    pub kind: Option<PunchKind>,
    pub date: Option<String>,
}

/// TS `assignShiftDates`: 같은 교대의 타각은 출근일에 귀속한다. 자정을 넘긴 타각은 직전 근무일의 근무표가
/// 익일 퇴근일 때만 그 근무일로 묶고, 그 밖에는 타각 날짜를 따른다.
pub fn assign_shift_dates(
    events: &[(String, PunchKind)],
    prior: &PriorShift,
    overnight: impl Fn(&str) -> bool,
) -> Vec<String> {
    let mut state = state_after(prior.kind);
    let mut shift = prior.date.clone();
    events
        .iter()
        .map(|(at, kind)| {
            let date = business_date(parse_instant(at).unwrap_or_default());
            let keep = match &shift {
                Some(current) if state != AttendanceState::Off && *kind != PunchKind::In => {
                    date == *current || (date == shift_day(current, 1) && overnight(current))
                }
                _ => false,
            };
            if !keep {
                shift = Some(date);
            }
            state = state_after(Some(*kind));
            shift.clone().unwrap_or_default()
        })
        .collect()
}

/// TS `compareDay`: 근무표와 타각으로 하루 상태를 판정한다. `now`는 Unix 밀리초다.
pub fn compare_day(
    date: &str,
    plan: Option<Plan>,
    events: Vec<WorkEvent>,
    prior: Option<PunchKind>,
    now: i64,
    regime: Option<WorkRegimeDay>,
) -> WorkDay {
    let start = day_bounds(date).map_or(0, |(start, _)| start);
    let scheduled = plan.as_ref().is_some_and(|plan| {
        !plan.days_off.iter().any(|off| off == date) && plan.weekdays.contains(&iso_weekday(date))
    });
    let mut state = state_after(prior);
    for event in &events {
        state = state_after(Some(event.kind));
    }
    let intervals = worked_intervals(&events);
    let worked_ms = intervals.iter().map(|i| i.end - i.start).sum();
    let night = night_ms(&intervals);
    let first = events
        .iter()
        .find(|event| event.kind == PunchKind::In)
        .map(|event| event.at.clone());
    let last = events
        .iter()
        .rev()
        .find(|event| event.kind == PunchKind::Out)
        .map(|event| event.at.clone());
    let assigned = plan.is_some() || regime.is_some();
    let status = if start > now {
        if scheduled {
            DayStatus::Planned
        } else if assigned {
            DayStatus::Rest
        } else {
            DayStatus::Unassigned
        }
    } else if state_after(prior) != AttendanceState::Off && (scheduled || !events.is_empty()) {
        DayStatus::Review
    } else if state != AttendanceState::Off && !events.is_empty() {
        DayStatus::Open
    } else if !events.is_empty() {
        if scheduled {
            DayStatus::Complete
        } else if assigned {
            DayStatus::Unscheduled
        } else {
            DayStatus::Review
        }
    } else if let (true, Some(plan)) = (scheduled, plan.as_ref()) {
        let end_day = shift_day(date, i64::from(plan.end_day_offset.unwrap_or(0)));
        let ends = parse_instant(&format!("{end_day}T{}:00+09:00", plan.end));
        // Date.parse가 NaN이면 비교가 거짓이라 planned다.
        if ends.is_some_and(|ends| now >= ends) {
            DayStatus::Missing
        } else {
            DayStatus::Planned
        }
    } else if assigned {
        DayStatus::Rest
    } else {
        DayStatus::Unassigned
    };
    let planned = match (&plan, scheduled) {
        (Some(plan), true) => plan_minutes(plan),
        _ => 0,
    };
    WorkDay {
        date: date.to_owned(),
        plan,
        regime,
        scheduled,
        planned,
        worked_ms,
        night_worked_ms: (night != 0).then_some(night),
        first,
        last,
        status,
        events,
        calendar: None,
        approved_absence_segments: None,
        leave_minutes: None,
        calendar_worked_ms: None,
        calendar_night_worked_ms: None,
        source_work_dates: None,
    }
}

/// TS `applyCalendarDays`: 근무일별 구간을 서울 달력일로 다시 모은다. 근무일 집계와 같은 날은 필드를 남기지
/// 않는다. `keep(index)`가 참인 날(마감 스냅샷)은 값을 바꾸지 않고 다른 날의 근거로만 쓴다.
pub fn apply_calendar_days(days: &mut [WorkDay], keep: impl Fn(usize) -> bool) {
    let mut shares: BTreeMap<String, (Share, BTreeSet<String>)> = BTreeMap::new();
    for day in days.iter() {
        for (date, share) in calendar_shares(&worked_intervals(&day.events)) {
            let total = shares.entry(date).or_default();
            total.0.worked_ms += share.worked_ms;
            total.0.night_ms += share.night_ms;
            total.1.insert(day.date.clone());
        }
    }
    for (index, day) in days.iter_mut().enumerate() {
        if keep(index) {
            continue;
        }
        let share = shares.get(&day.date);
        let worked = share.map_or(0, |(share, _)| share.worked_ms);
        let night = share.map_or(0, |(share, _)| share.night_ms);
        let sources: Vec<String> = share
            .map(|(_, sources)| sources.iter().cloned().collect())
            .unwrap_or_default();
        if worked == day.worked_ms
            && night == day.night_worked_ms.unwrap_or(0)
            && sources.iter().all(|source| *source == day.date)
        {
            continue;
        }
        day.calendar_worked_ms = Some(worked);
        day.calendar_night_worked_ms = Some(night);
        day.source_work_dates = Some(sources);
    }
}

/// TS `totals`.
pub fn totals(days: &[WorkDay]) -> WorkTotals {
    let sum = |pick: &dyn Fn(&WorkDay) -> i64| days.iter().map(pick).sum::<i64>();
    let leave = sum(&|day| day.leave_minutes.unwrap_or(0));
    let night = sum(&|day| day.night_worked_ms.unwrap_or(0));
    let calendar = days.iter().any(|day| day.calendar_worked_ms.is_some());
    WorkTotals {
        leave_minutes: (leave > 0).then_some(leave),
        planned: sum(&|day| day.planned),
        worked: sum(&|day| day.worked_ms).div_euclid(60_000),
        issues: days
            .iter()
            .filter(|day| {
                matches!(
                    day.status,
                    DayStatus::Open | DayStatus::Missing | DayStatus::Review
                )
            })
            .count()
            .try_into()
            .unwrap_or(i64::MAX),
        night_worked_minutes: (night != 0).then(|| night.div_euclid(60_000)),
        calendar_worked_minutes: calendar.then(|| {
            sum(&|day| day.calendar_worked_ms.unwrap_or(day.worked_ms)).div_euclid(60_000)
        }),
        calendar_night_worked_minutes: calendar.then(|| {
            sum(&|day| {
                day.calendar_night_worked_ms
                    .or(day.night_worked_ms)
                    .unwrap_or(0)
            })
            .div_euclid(60_000)
        }),
    }
}

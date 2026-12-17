//! 타각 상태와 하루 근무 합산. TS `packages/core/attendance.ts`.
//!
//! 시각은 Unix 밀리초(JS `Date#getTime`)로 다룬다. 업무 시간대는 서울(UTC+9, 일광 절약 없음)이다.

use ::time::{
    Date, OffsetDateTime, format_description::well_known::Rfc3339, macros::format_description,
};
use ax_kernel::time::{self, BUSINESS_UTC_OFFSET, iso_date, js_iso_string};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// 타각 종류(TS `punchKinds`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub enum PunchKind {
    In,
    Break,
    Resume,
    Out,
}

impl PunchKind {
    /// DB `attendance_punches.kind` 문자열.
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "IN" => Some(Self::In),
            "BREAK" => Some(Self::Break),
            "RESUME" => Some(Self::Resume),
            "OUT" => Some(Self::Out),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::In => "IN",
            Self::Break => "BREAK",
            Self::Resume => "RESUME",
            Self::Out => "OUT",
        }
    }
}

// 근태 상태(TS `AttendanceState`). OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum AttendanceState {
    Off,
    Working,
    Break,
}

/// TS `stateAfter`.
pub fn state_after(kind: Option<PunchKind>) -> AttendanceState {
    match kind {
        Some(PunchKind::In | PunchKind::Resume) => AttendanceState::Working,
        Some(PunchKind::Break) => AttendanceState::Break,
        Some(PunchKind::Out) | None => AttendanceState::Off,
    }
}

/// TS `nextPunches`: 상태마다 다음에 올 수 있는 타각.
pub fn next_punches(state: AttendanceState) -> &'static [PunchKind] {
    match state {
        AttendanceState::Off => &[PunchKind::In],
        AttendanceState::Working => &[PunchKind::Break, PunchKind::Out],
        AttendanceState::Break => &[PunchKind::Resume, PunchKind::Out],
    }
}

const DAY_MS: i64 = 86_400_000;

/// `YYYY-MM-DD` 날짜. 형식이 다르면 `None`이다.
pub fn parse_date(day: &str) -> Option<Date> {
    Date::parse(day, format_description!("[year]-[month]-[day]")).ok()
}

/// 시각의 Unix 밀리초(JS `Date#getTime`).
pub fn unix_ms(at: OffsetDateTime) -> i64 {
    i64::try_from(at.unix_timestamp_nanos().div_euclid(1_000_000)).unwrap_or_default()
}

/// Unix 밀리초의 시각. 범위 밖이면 Unix 기준 시각이다.
pub fn from_unix_ms(ms: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or(OffsetDateTime::UNIX_EPOCH)
}

/// ISO 시각(`Date.parse`가 읽는 `Date#toISOString`, `...+09:00` 형식)의 Unix 밀리초. 읽지 못하면 `None`이다.
pub fn parse_instant(at: &str) -> Option<i64> {
    // 과거 월마감의 분 단위 ISO 시각도 JS Date와 같이 읽는다.
    if matches!(at.as_bytes().get(16), Some(b'Z' | b'z' | b'+' | b'-')) {
        let (minute, zone) = at.split_at_checked(16)?;
        return OffsetDateTime::parse(&format!("{minute}:00{zone}"), &Rfc3339)
            .ok()
            .map(unix_ms);
    }
    OffsetDateTime::parse(at, &Rfc3339).ok().map(unix_ms)
}

/// Unix 밀리초의 `Date#toISOString`.
pub fn format_instant(ms: i64) -> String {
    js_iso_string(ms).unwrap_or_default()
}

/// TS `businessDate(new Date(ms))`: 서울 날짜.
pub fn business_date(ms: i64) -> String {
    iso_date(time::business_date(from_unix_ms(ms)))
}

/// TS `dayBounds`: 서울 날짜의 0시와 다음 날 0시(Unix 밀리초). 형식이 다르면 `None`이다.
pub fn day_bounds(day: &str) -> Option<(i64, i64)> {
    let start = unix_ms(
        parse_date(day)?
            .midnight()
            .assume_offset(BUSINESS_UTC_OFFSET),
    );
    Some((start, start + DAY_MS))
}

/// 하루 합산에 넣는 타각 하나. `at`은 ISO 시각이다.
pub trait Timed {
    fn at(&self) -> &str;
    fn kind(&self) -> PunchKind;
}

/// TS `summarizeDay` 결과에서 `events`를 뺀 값(호출 측이 응답 모양에 맞춰 붙인다).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DaySummary {
    pub worked_minutes: i64,
    pub state: AttendanceState,
    pub carried_in: bool,
}

/// TS `summarizeDay`: 근무 중 구간을 밀리초로 더해 분으로 내린다. 끝은 지난 날짜면 다음 자정, 오늘이면 조회 시각이다.
pub fn summarize_day<E: Timed>(
    start: i64,
    until: i64,
    prior: Option<PunchKind>,
    events: &[E],
) -> DaySummary {
    let mut state = state_after(prior);
    let carried_in = state != AttendanceState::Off;
    let mut cursor = start;
    let mut worked = 0_i64;
    for event in events {
        let at = parse_instant(event.at()).unwrap_or(cursor);
        if state == AttendanceState::Working {
            worked += at - cursor;
        }
        cursor = at;
        state = state_after(Some(event.kind()));
    }
    if state == AttendanceState::Working {
        worked += until - cursor;
    }
    DaySummary {
        worked_minutes: worked.div_euclid(60_000),
        state,
        carried_in,
    }
}

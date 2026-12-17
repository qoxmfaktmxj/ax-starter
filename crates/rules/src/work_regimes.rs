//! TS `packages/core/work-regimes.ts`의 근로시간제 배정 검증과 정산.

mod settlement;
pub use settlement::{
    calculate_work_regime_settlement, can_resolve_work_regime_facts, can_review_work_regime_facts,
};

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize, Serializer};
use utoipa::ToSchema;

use crate::{
    attendance::{day_bounds, parse_date},
    day_work::{month_end, plan_clock, shift_day, week_start},
};

const MINUTES_PER_WEEK: i64 = 40 * 60;
const REST_MINUTES: i64 = 11 * 60;
const MAX_PERIOD_DAYS: i64 = 185;
const MINUTE_EPSILON: f64 = 1e-8;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeWindow)]
pub struct Window {
    pub start: String,
    pub end: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimePlanDay)]
pub struct PlanDay {
    pub date: String,
    pub start: String,
    pub end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub break_start: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub break_end: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notified_on: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeAssignment)]
pub struct Assignment {
    pub kind: String,
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agreement_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agreement_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work_rules_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wage_protection_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wage_protection_method: Option<String>,
    pub eligibility_confirmed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub standard_day_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agreed_total_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub core_window: Option<Window>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub flex_window: Option<Window>,
    pub days: Vec<PlanDay>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, Copy)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeEvidenceSegment)]
pub struct EvidenceSegment {
    #[serde(serialize_with = "serialize_minute")]
    pub start: f64,
    #[serde(serialize_with = "serialize_minute")]
    pub end: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeFact)]
pub struct Fact {
    pub date: String,
    pub actual_minutes: i64,
    pub paid_absence_minutes: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub approved_absence_minutes: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub worked_segments: Option<Vec<EvidenceSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub approved_absence_segments: Option<Vec<EvidenceSegment>>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeOptions)]
pub struct Options {
    pub as_of: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub effective_from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub effective_to: Option<String>,
    #[serde(default)]
    pub changed_during_period: bool,
    #[serde(default)]
    pub verified_change_boundary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = WorkRegimeReviewResolution)]
pub struct Resolution {
    pub accepted_issue_codes: Vec<String>,
    pub action_memo: String,
    pub payroll_review_memo: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeIssue)]
pub struct Issue {
    pub code: String,
    pub message: String,
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub uncovered_windows: Option<Vec<EvidenceSegment>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema, Default)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeTotals)]
pub struct Totals {
    pub planned_minutes: i64,
    pub actual_minutes: i64,
    pub paid_absence_minutes: i64,
    pub approved_absence_minutes: i64,
    pub credited_minutes: i64,
    pub planned_day_excess_minutes: i64,
    pub reference_minutes: i64,
    pub reference_excess_minutes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeSlice)]
pub struct Slice {
    #[serde(flatten)]
    pub totals: Totals,
    pub complete: bool,
    pub from: String,
    pub to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub month: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = WorkRegimeSettlement)]
pub struct Settlement {
    #[serde(flatten)]
    pub totals: Totals,
    pub kind: String,
    pub status: String,
    pub effective_from: String,
    pub effective_to: String,
    #[schema(required = true)]
    pub agreed_total_minutes: Option<i64>,
    #[schema(required = true)]
    pub agreed_work_excess_minutes: Option<i64>,
    pub short_employment: bool,
    pub period_months: Vec<Slice>,
    pub monthly_reviews: Vec<Slice>,
    pub issues: Vec<Issue>,
    pub reviewable_issue_codes: Vec<String>,
    pub blocking_issue_codes: Vec<String>,
}

// JS JSON.stringify는 정수인 증빙 구간 끝점에 소수점을 붙이지 않는다.
fn serialize_minute<S: Serializer>(minute: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    if minute.fract() == 0.0 {
        #[allow(clippy::cast_possible_truncation)]
        serializer.serialize_i64(*minute as i64)
    } else {
        serializer.serialize_f64(*minute)
    }
}

fn issue(code: &str, message: &str, date: Option<&str>, severity: &str) -> Issue {
    Issue {
        code: code.to_owned(),
        message: message.to_owned(),
        severity: severity.to_owned(),
        date: date.map(str::to_owned),
        uncovered_windows: None,
    }
}

fn day_count(from: &str, to: &str) -> i64 {
    match (parse_date(from), parse_date(to)) {
        (Some(first), Some(last)) => (last - first).whole_days() + 1,
        _ => 0,
    }
}

pub fn work_regime_month_end(from: &str, months: i64) -> String {
    let Some(start) = parse_date(from) else {
        return from.to_owned();
    };
    let ordinal = i64::from(start.year()) * 12 + i64::from(u8::from(start.month())) - 1 + months;
    let first = format!(
        "{:04}-{:02}-01",
        ordinal.div_euclid(12),
        ordinal.rem_euclid(12) + 1
    );
    let last = month_end(&first);
    if parse_date(&last).is_some_and(|date| start.day() > date.day()) {
        last
    } else {
        shift_day(&first, i64::from(start.day()) - 2)
    }
}

pub fn is_selective_work_regime(kind: &str) -> bool {
    matches!(kind, "SELECTIVE_STANDARD" | "SELECTIVE_RND")
}

fn reference(days: i64) -> i64 {
    days.max(0) * MINUTES_PER_WEEK / 7
}

fn reference_excess(actual_minutes: i64, days: i64) -> i64 {
    (actual_minutes * 7 - days.max(0) * MINUTES_PER_WEEK).max(0) / 7
}

pub fn work_regime_plan_minutes(day: &PlanDay) -> i64 {
    let pause = match (&day.break_start, &day.break_end) {
        (Some(start), Some(end)) => plan_clock(end, None) - plan_clock(start, None),
        _ => 0,
    };
    plan_clock(&day.end, None) - plan_clock(&day.start, None) - pause
}

fn invalid_plan_day(day: &PlanDay) -> bool {
    day.start >= day.end
        || match (&day.break_start, &day.break_end) {
            (None, None) => false,
            (Some(start), Some(end)) => *start <= day.start || start >= end || *end >= day.end,
            _ => true,
        }
        || work_regime_plan_minutes(day) <= 0
}

fn needs_rest(a: &Assignment) -> bool {
    a.kind == "FLEXIBLE_6_MONTH"
        || (a.kind == "SELECTIVE_RND" && a.to > work_regime_month_end(&a.from, 1))
}

fn date_time(date: &str, time: &str) -> i64 {
    day_bounds(date).map_or(0, |(start, _)| start + plan_clock(time, None) * 60_000)
}

fn merged_segments(mut parts: Vec<EvidenceSegment>) -> Vec<EvidenceSegment> {
    parts.sort_by(|a, b| a.start.total_cmp(&b.start));
    let mut merged: Vec<EvidenceSegment> = Vec::new();
    for part in parts {
        if let Some(last) = merged.last_mut()
            && part.start <= last.end + MINUTE_EPSILON
        {
            last.end = last.end.max(part.end);
        } else {
            merged.push(part);
        }
    }
    merged
}

fn evidence_minutes(parts: &[EvidenceSegment]) -> Option<f64> {
    if parts.iter().any(|p| {
        !p.start.is_finite()
            || !p.end.is_finite()
            || p.start < 0.0
            || p.end > 1440.0
            || p.start >= p.end
    }) {
        return None;
    }
    Some(
        merged_segments(parts.to_vec())
            .iter()
            .fold(0.0, |sum, p| sum + p.end - p.start),
    )
}

#[allow(clippy::cast_precision_loss)] // 계약의 분 단위 값은 모두 0..=1440이다.
fn core_window_issue(
    core: &Window,
    plan: &PlanDay,
    fact: &Fact,
    approved_minutes: i64,
) -> Option<Issue> {
    let worked = fact.worked_segments.as_deref();
    let absence = fact.approved_absence_segments.as_deref();
    let date = Some(fact.date.as_str());
    if worked.is_some_and(|parts| {
        evidence_minutes(parts)
            .is_none_or(|m| (m + MINUTE_EPSILON).floor() != fact.actual_minutes as f64)
    }) || absence.is_some_and(|parts| {
        evidence_minutes(parts)
            .is_none_or(|m| (m - approved_minutes as f64).abs() >= MINUTE_EPSILON)
    }) {
        return Some(issue(
            "CORE_EVIDENCE_MISMATCH",
            "근로/승인 휴가의 구간과 확정 분수가 일치하지 않습니다.",
            date,
            "BLOCKING",
        ));
    }
    if (worked.is_none() && fact.actual_minutes > 0) || (absence.is_none() && approved_minutes > 0)
    {
        return Some(issue(
            "CORE_EVIDENCE_MISSING",
            "의무시간대를 확인하는 데 필요한 근로 또는 승인 휴가 구간 기록이 없습니다.",
            date,
            "BLOCKING",
        ));
    }

    let minute = |clock: &str| plan_clock(clock, None) as f64;
    let mut parts = worked.unwrap_or_default().to_vec();
    parts.extend_from_slice(absence.unwrap_or_default());
    if let (Some(start), Some(end)) = (&plan.break_start, &plan.break_end) {
        parts.push(EvidenceSegment {
            start: minute(start),
            end: minute(end),
        });
    }
    let from = minute(&core.start);
    let to = minute(&core.end);
    let mut cursor = from;
    let mut uncovered = Vec::new();
    for part in merged_segments(parts) {
        let start = part.start.max(from);
        let end = part.end.min(to);
        if end <= start {
            continue;
        }
        if start > cursor + MINUTE_EPSILON {
            uncovered.push(EvidenceSegment {
                start: cursor,
                end: start,
            });
        }
        cursor = cursor.max(end);
    }
    if cursor < to - MINUTE_EPSILON {
        uncovered.push(EvidenceSegment {
            start: cursor,
            end: to,
        });
    }
    if uncovered.is_empty() {
        return None;
    }
    let mut review = issue(
        "ACTUAL_WINDOW_REVIEW",
        "실근로, 승인 휴가 또는 예정 휴게로 덮이지 않은 의무시간대가 있습니다.",
        date,
        "REVIEW",
    );
    review.uncovered_windows = Some(uncovered);
    Some(review)
}

fn required_break(minutes: i64) -> i64 {
    match minutes {
        480.. => 60,
        240.. => 30,
        _ => 0,
    }
}

pub fn validate_work_regime(a: &Assignment) -> Vec<Issue> {
    let mut issues = Vec::new();
    let mut block = |code: &str, message: &str, date: Option<&str>| {
        issues.push(issue(code, message, date, "BLOCKING"))
    };
    let selective = is_selective_work_regime(&a.kind);
    let two_weeks = a.kind == "FLEXIBLE_2_WEEK";
    let long_flex = a.kind == "FLEXIBLE_6_MONTH";
    let count = day_count(&a.from, &a.to);
    let max_months = match a.kind.as_str() {
        "SELECTIVE_STANDARD" => 1,
        "FLEXIBLE_6_MONTH" => 6,
        _ => 3,
    };
    let too_long = if two_weeks {
        count > 14
    } else {
        a.to > work_regime_month_end(&a.from, max_months)
    };
    if !(1..=MAX_PERIOD_DAYS).contains(&count)
        || too_long
        || (long_flex && a.to <= work_regime_month_end(&a.from, 3))
    {
        block(
            "PERIOD_LIMIT",
            "선택한 근무제의 정산기간 또는 단위기간을 초과하거나 충족하지 못했습니다.",
            None,
        );
    }
    if !a.eligibility_confirmed {
        block(
            "ELIGIBILITY_REQUIRED",
            "대상 근로자 범위와 적용 가능 여부를 확인하세요.",
            None,
        );
    }
    let absent = |value: &Option<String>| value.as_deref().is_none_or(str::is_empty);
    if (selective || two_weeks) && absent(&a.work_rules_ref) {
        block("WORK_RULES_REQUIRED", "취업규칙 근거를 입력하세요.", None);
    }
    if !two_weeks
        && (absent(&a.agreement_ref)
            || absent(&a.agreement_date)
            || a.agreement_date.as_ref().is_some_and(|d| d > &a.from))
    {
        block(
            "AGREEMENT_REQUIRED",
            "배정 시작일까지 체결한 근로자대표 서면합의 근거와 날짜를 입력하세요.",
            None,
        );
    }
    if !selective
        && (absent(&a.wage_protection_ref) || (long_flex && absent(&a.wage_protection_method)))
    {
        block(
            "WAGE_PROTECTION_REQUIRED",
            "임금보전 근거와 필요한 이행 방식을 입력하세요.",
            None,
        );
    }
    let core = a.core_window.as_ref();
    let flex = a.flex_window.as_ref();
    let agreed = a.agreed_total_minutes.unwrap_or_default();
    let standard = a.standard_day_minutes.unwrap_or_default();
    if selective && (standard == 0 || agreed == 0) {
        block(
            "SELECTIVE_HOURS_REQUIRED",
            "선택근무 합의 총시간과 1일 표준근로시간을 입력하세요.",
            None,
        );
    }
    if selective && agreed > reference(count) {
        block(
            "AGREED_TOTAL_LIMIT",
            "선택근무 합의 총시간의 주 평균이 40시간을 초과합니다.",
            None,
        );
    }
    if !selective && (core.is_some() || flex.is_some() || standard != 0 || agreed != 0) {
        block(
            "SELECTIVE_FIELDS_ONLY",
            "고정/선택 시간대와 표준시간/합의 총시간은 선택근무에 적용됩니다.",
            None,
        );
    }
    if core.is_some_and(|w| w.start >= w.end)
        || flex.is_some_and(|w| w.start >= w.end)
        || core
            .zip(flex)
            .is_some_and(|(c, f)| c.start < f.start || c.end > f.end)
    {
        block(
            "WINDOW_RANGE",
            "고정근무 시간대와 선택근무 가능 시간대의 범위를 확인하세요.",
            None,
        );
    }

    let mut days: Vec<_> = a.days.iter().collect();
    days.sort_by_key(|d| &d.date);
    let mut seen = BTreeSet::new();
    let mut weeks: BTreeMap<String, Vec<&PlanDay>> = BTreeMap::new();
    let mut total = 0;
    let mut prior: Option<&PlanDay> = None;
    let check_rest = needs_rest(a);
    for day in days {
        let date = Some(day.date.as_str());
        if day.date < a.from || day.date > a.to || !seen.insert(&day.date) {
            block(
                "PLAN_DATE",
                "중복되지 않는 적용 기간 내 근무일을 입력하세요.",
                date,
            );
            continue;
        }
        if invalid_plan_day(day) {
            block("PLAN_TIME", "근무 및 휴게 시간 범위를 확인하세요.", date);
            continue;
        }
        let planned = work_regime_plan_minutes(day);
        total += planned;
        if !selective && !two_weeks && planned > 12 * 60 {
            block(
                "DAILY_PLAN_LIMIT",
                "탄력근무의 일별 계획 시간이 12시간을 초과합니다.",
                date,
            );
        }
        if selective
            && (flex.is_some_and(|w| day.start < w.start || day.end > w.end)
                || core.is_some_and(|w| day.start > w.start || day.end < w.end))
        {
            block(
                "PLAN_WINDOW",
                "선택근무 예정 시간이 합의된 시간대를 벗어납니다.",
                date,
            );
        }
        if plan_clock(&day.end, None) - plan_clock(&day.start, None) - planned
            < required_break(planned)
        {
            block(
                "PLAN_BREAK",
                "계획 근로시간에 필요한 휴게시간을 확인하세요.",
                date,
            );
        }
        if check_rest
            && prior.is_some_and(|prev| {
                date_time(&day.date, &day.start) - date_time(&prev.date, &prev.end)
                    < REST_MINUTES * 60_000
            })
        {
            block(
                "PLAN_REST",
                "계획된 근무일 사이에 연속 휴식 11시간이 부족합니다.",
                date,
            );
        }
        prior = Some(day);
        weeks.entry(week_start(&day.date)).or_default().push(day);
    }
    if total == 0 {
        block(
            "PLAN_REQUIRED",
            "실제 적용할 근무일별 계획을 입력하세요.",
            None,
        );
    }
    if total > reference(count) || (selective && agreed != 0 && total > agreed) {
        block(
            "PERIOD_PLAN_LIMIT",
            "계획 총시간이 적용 기간의 주 평균 한도 또는 합의 총시간을 초과합니다.",
            None,
        );
    }
    if !selective {
        let limit = if two_weeks { 48 * 60 } else { 52 * 60 };
        for (week, rows) in weeks {
            if rows
                .iter()
                .map(|day| work_regime_plan_minutes(day))
                .sum::<i64>()
                > limit
            {
                block(
                    "WEEKLY_PLAN_LIMIT",
                    "탄력근무의 주별 계획 시간이 한도를 초과합니다.",
                    Some(&week),
                );
            }
            if long_flex && let Some(first) = rows.first() {
                let deadline = shift_day(&first.date, -14);
                for day in rows {
                    if day
                        .notified_on
                        .as_ref()
                        .is_none_or(|notified| notified.is_empty() || notified > &deadline)
                    {
                        block(
                            "NOTICE_REQUIRED",
                            "해당 주의 첫 근무일 2주 전까지의 일별 근무 통보 근거가 필요합니다.",
                            Some(&day.date),
                        );
                    }
                }
            }
        }
    }
    issues
}

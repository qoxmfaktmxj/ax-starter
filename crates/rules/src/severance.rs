//! packages/core/severance.ts의 계속근로, 평균임금 및 통상임금 계산.
use crate::{attendance::parse_date, day_work::shift_day};
use ax_kernel::{
    time::iso_date,
    validate::{is_iso_date, is_uuid, js_trim},
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use time::Date;
use utoipa::ToSchema;

pub const RULE_VERSION: &str = "KR-STATUTORY-SEVERANCE-2026-12-v2";

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeveranceAmount {
    pub amount: String,
    #[schema(min_length = 1, max_length = 160)]
    pub evidence_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeveranceServiceExclusion {
    #[schema(format=Date)]
    pub from: String,
    #[schema(format=Date)]
    pub to: String,
    pub evidence_ref: String,
    pub protected_period_excluded: bool,
    #[schema(pattern = "^(AGREED_PERSONAL_LEAVE|BELOW_15_HOURS)$")]
    pub reason: String,
    pub basis: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, minimum = 0, maximum = 3599)]
    pub scheduled_minutes4_weeks: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeveranceWagePeriod {
    #[schema(format=Date)]
    pub from: String,
    #[schema(format=Date)]
    pub to: String,
    pub amount: String,
    pub evidence_ref: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(required, nullable = false, pattern = "^(DIRECT|PAYROLL)$")]
    pub source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Uuid)]
    pub payroll_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub unpaid_wage: Option<SeveranceAmount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeveranceExcludedPeriod {
    #[schema(format=Date)]
    pub from: String,
    #[schema(format=Date)]
    pub to: String,
    pub amount: String,
    pub evidence_ref: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SeveranceEvidence {
    #[schema(pattern = "^(STATUTORY|DB|DC|UNKNOWN)$")]
    pub plan: String,
    pub continuity_confirmed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, min_length = 1, max_length = 160)]
    pub service_evidence_ref: Option<String>,
    #[schema(required, minimum = 0, maximum = 40320)]
    pub scheduled_minutes4_weeks: Option<i32>,
    pub stable_working_hours: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, max_items = 366)]
    pub service_exclusions: Option<Vec<SeveranceServiceExclusion>>,
    #[schema(max_items = 24)]
    pub wage_periods: Vec<SeveranceWagePeriod>,
    #[schema(max_items = 92)]
    pub excluded_periods: Vec<SeveranceExcludedPeriod>,
    #[schema(required)]
    pub bonus: Option<SeveranceAmount>,
    #[schema(required)]
    pub annual_leave_allowance: Option<SeveranceAmount>,
    #[schema(required)]
    pub ordinary_daily_wage: Option<SeveranceAmount>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SeveranceWindow {
    pub event_date: String,
    pub period_start: String,
    pub period_end: String,
    pub base_days: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SeveranceIssue {
    pub code: String,
    pub message: String,
}

impl SeveranceIssue {
    pub(crate) fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.to_owned(),
            message: message.to_owned(),
        }
    }
}

// sourceVersion의 JSON 키 순서도 기존 산정 결과와 같게 유지한다.
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SeveranceResult {
    #[schema(pattern = "^(REVIEW_REQUIRED|INELIGIBLE|CALCULATED)$")]
    pub status: String,
    #[schema(required)]
    pub service_days: Option<i64>,
    pub total_service_days: Option<i64>,
    pub service_excluded_days: Option<i64>,
    #[schema(required)]
    pub event_date: Option<String>,
    #[schema(required)]
    pub period_start: Option<String>,
    #[schema(required)]
    pub period_end: Option<String>,
    #[schema(required)]
    pub base_days: Option<i64>,
    #[schema(required)]
    pub excluded_days: Option<i64>,
    #[schema(required)]
    pub average_days: Option<i64>,
    #[schema(required)]
    pub ordinary_period_wages: Option<String>,
    #[schema(required)]
    pub excluded_wages: Option<String>,
    #[schema(required)]
    pub bonus_included: Option<String>,
    #[schema(required)]
    pub annual_leave_allowance_included: Option<String>,
    #[schema(required)]
    pub average_daily_wage: Option<String>,
    #[schema(required)]
    pub ordinary_daily_wage: Option<String>,
    #[schema(required)]
    pub basis: Option<String>,
    #[schema(required)]
    pub gross_won: Option<String>,
    pub issues: Vec<SeveranceIssue>,
    pub rule_version: String,
}

pub fn work_date(text: &str) -> bool {
    is_iso_date(text) && ("1900-01-01"..="9998-12-31").contains(&text)
}

pub fn won(text: &str) -> Option<i128> {
    if text.len() > 16
        || (text.len() > 1 && text.starts_with('0'))
        || !text.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    text.parse().ok()
}

fn cents(text: &str) -> Option<i128> {
    let Some((whole, frac)) = text.split_once('.') else {
        return won(text).map(|v| v * 100);
    };
    if !(1..=2).contains(&frac.len()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some(won(whole)? * 100 + frac.parse::<i128>().ok()? * if frac.len() == 1 { 10 } else { 1 })
}

fn doc(text: &str) -> bool {
    (1..=160).contains(&js_trim(text).chars().count())
}

impl SeveranceAmount {
    pub fn valid(&self) -> bool {
        won(&self.amount).is_some() && doc(&self.evidence_ref)
    }
}

impl SeveranceServiceExclusion {
    fn valid(&self) -> bool {
        work_date(&self.from)
            && work_date(&self.to)
            && doc(&self.evidence_ref)
            && !self.protected_period_excluded
            && match self.reason.as_str() {
                "AGREED_PERSONAL_LEAVE" => {
                    matches!(self.basis.as_str(), "COLLECTIVE_AGREEMENT" | "WORK_RULES")
                        && self.scheduled_minutes4_weeks.is_none()
                }
                "BELOW_15_HOURS" => {
                    self.basis == "RETIREMENT_BENEFIT_ACT_ARTICLE_4"
                        && matches!(self.scheduled_minutes4_weeks, Some(0..=3599))
                }
                _ => false,
            }
    }
}

impl SeveranceEvidence {
    pub fn valid(&self, draft: bool) -> bool {
        let exclusions = self.service_exclusions.as_deref().unwrap_or_default();
        let valid_date = if draft { is_iso_date } else { work_date };
        matches!(self.plan.as_str(), "STATUTORY" | "DB" | "DC" | "UNKNOWN")
            && self.service_evidence_ref.as_deref().is_none_or(doc)
            && matches!(self.scheduled_minutes4_weeks, None | Some(0..=40320))
            && exclusions.len() <= 366
            && exclusions.iter().all(SeveranceServiceExclusion::valid)
            && self.wage_periods.len() <= if draft { 24 } else { 92 }
            && self.wage_periods.iter().all(|w| {
                valid_date(&w.from)
                    && valid_date(&w.to)
                    && won(&w.amount).is_some()
                    && doc(&w.evidence_ref)
                    && match (draft, w.source.as_deref()) {
                        (false, None) | (true, Some("DIRECT")) => {
                            w.payroll_run_id.is_none() && w.unpaid_wage.is_none()
                        }
                        (true, Some("PAYROLL")) => {
                            w.payroll_run_id.as_deref().is_some_and(is_uuid)
                                && w.unpaid_wage.as_ref().is_none_or(SeveranceAmount::valid)
                        }
                        _ => false,
                    }
            })
            && self.excluded_periods.len() <= 92
            && self.excluded_periods.iter().all(|e| {
                work_date(&e.from)
                    && work_date(&e.to)
                    && won(&e.amount).is_some()
                    && doc(&e.evidence_ref)
                    && matches!(
                        e.reason.as_str(),
                        "PROBATION"
                            | "EMPLOYER_SHUTDOWN"
                            | "MATERNITY"
                            | "WORK_INJURY"
                            | "STATUTORY_CHILDCARE_LEAVE"
                            | "LABOR_DISPUTE"
                            | "UNPAID_PUBLIC_DUTY"
                            | "APPROVED_NONWORK_LEAVE"
                            | "CHILDCARE_SHORT_WORK"
                            | "FAMILY_CARE"
                    )
            })
            && self.bonus.as_ref().is_none_or(SeveranceAmount::valid)
            && self
                .annual_leave_allowance
                .as_ref()
                .is_none_or(SeveranceAmount::valid)
            && self
                .ordinary_daily_wage
                .as_ref()
                .is_none_or(|d| cents(&d.amount).is_some() && doc(&d.evidence_ref))
    }
}

pub fn derive_severance_window(last: &str) -> Option<SeveranceWindow> {
    if !work_date(last) {
        return None;
    }
    let event = parse_date(last)?.next_day()?;
    let event_date = iso_date(event);
    if !work_date(&event_date) {
        return None;
    }
    let mut month = event.month();
    let mut year = event.year();
    for _ in 0..3 {
        if month == time::Month::January {
            year -= 1;
        }
        month = month.previous();
    }
    let first = Date::from_calendar_date(year, month, event.day()).ok()?;
    if first.year() < 1900 {
        return None;
    }
    Some(SeveranceWindow {
        event_date,
        period_start: iso_date(first),
        period_end: last.to_owned(),
        base_days: (event - first).whole_days(),
    })
}

fn anniversary(start: &str) -> String {
    let Some(day) = parse_date(start) else {
        return start.to_owned();
    };
    let next = day.year() + 1;
    day.replace_year(next)
        .map(iso_date)
        .unwrap_or_else(|_| format!("{next}-03-01"))
}

fn distance(from: &str, to: &str) -> i64 {
    parse_date(from)
        .zip(parse_date(to))
        .map_or(0, |(a, b)| (b - a).whole_days())
}

fn fixed_two(n: i128, d: i128) -> String {
    let value = (n * 200 + d) / (2 * d);
    format!("{}.{:02}", value / 100, value % 100)
}

fn service_exclusion_days(
    hire: &str,
    last: &str,
    event: &str,
    evidence: &SeveranceEvidence,
) -> Result<(i64, bool), SeveranceIssue> {
    let mut rows = evidence
        .service_exclusions
        .as_deref()
        .unwrap_or_default()
        .iter()
        .collect::<Vec<_>>();
    rows.sort_by_key(|s| &s.from);
    let mut excluded = 0;
    let mut start = hire.to_owned();
    let mut full_year = false;
    for row in rows {
        let days = distance(&row.from, &row.to) + 1;
        if row.from < start || row.to.as_str() > last || days <= 0 {
            return Err(SeveranceIssue::new(
                "SERVICE_EXCLUSION_PERIOD",
                "겹치지 않는 계속근로 제외기간을 재직기간 안에 입력하세요.",
            ));
        }
        if evidence
            .excluded_periods
            .iter()
            .any(|p| p.reason != "APPROVED_NONWORK_LEAVE" && row.from <= p.to && p.from <= row.to)
        {
            return Err(SeveranceIssue::new(
                "SERVICE_PROTECTED_PERIOD",
                "법정 보호기간과 겹치는 구간을 계속근로기간에서 빼지 마세요.",
            ));
        }
        if row.reason == "BELOW_15_HOURS" && (days != 28 || distance(&row.from, event) % 28 != 0) {
            return Err(SeveranceIssue::new(
                "SERVICE_EXCLUSION_HOURS_WINDOW",
                "초단시간 제외기간은 산정 사유일을 기준으로 역산한 4주 전체여야 합니다.",
            ));
        }
        full_year |= anniversary(&start) <= row.from;
        start = shift_day(&row.to, 1);
        excluded += days;
    }
    Ok((excluded, full_year || anniversary(&start).as_str() <= event))
}

fn wages(
    base: &mut SeveranceResult,
    window: &SeveranceWindow,
    evidence: &SeveranceEvidence,
    service_days: i64,
) {
    let mut rows = evidence.wage_periods.iter().collect::<Vec<_>>();
    rows.sort_by_key(|r| &r.from);
    let mut cursor = window.period_start.clone();
    let covered = rows.iter().all(|r| {
        if r.from != cursor || r.to < r.from || r.to > window.period_end {
            return false;
        }
        cursor = shift_day(&r.to, 1);
        true
    });
    if !covered || cursor != window.event_date {
        base.issues.push(SeveranceIssue::new(
            "WAGE_PERIOD_COVERAGE",
            "직전 3개월의 정확한 임금 귀속 구간을 날짜 누락과 중복 없이 입력하세요.",
        ));
    }
    let mut excluded_days = 0;
    let mut excluded_for_row = BTreeMap::<&str, i128>::new();
    let mut exclusions = evidence.excluded_periods.iter().collect::<Vec<_>>();
    exclusions.sort_by_key(|r| &r.from);
    for (i, row) in exclusions.iter().enumerate() {
        let parent = rows.iter().find(|w| w.from <= row.from && row.to <= w.to);
        let Some(parent) = parent.filter(|_| {
            row.from >= window.period_start
                && row.to <= window.period_end
                && row.from <= row.to
                && (i == 0 || exclusions[i - 1].to < row.from)
        }) else {
            base.issues.push(SeveranceIssue::new(
                "EXCLUSION_PERIOD",
                "겹치지 않는 제외기간을 각 임금 귀속 구간 안에서 나누어 입력하세요.",
            ));
            break;
        };
        let total = excluded_for_row
            .get(parent.from.as_str())
            .copied()
            .unwrap_or(0)
            + won(&row.amount).unwrap_or(0);
        if total > won(&parent.amount).unwrap_or(0)
            || (row.reason == "UNPAID_PUBLIC_DUTY" && row.amount != "0")
        {
            base.issues.push(SeveranceIssue::new(
                "EXCLUSION_WAGES",
                "해당 구간의 제외 임금과 무급 의무이행 증빙을 다시 확인하세요.",
            ));
            break;
        }
        excluded_for_row.insert(&parent.from, total);
        excluded_days += distance(&row.from, &row.to) + 1;
    }
    let average_days = window.base_days - excluded_days;
    if average_days <= 0 {
        base.issues.push(SeveranceIssue::new(
            "AVERAGE_WAGE_SPECIAL",
            "산입할 일수가 없어 평균임금 특례를 별도로 확인하세요.",
        ));
    }
    let annual = evidence
        .bonus
        .as_ref()
        .zip(evidence.annual_leave_allowance.as_ref());
    if annual.is_none() {
        base.issues.push(SeveranceIssue::new(
            "ANNUAL_WAGE_EVIDENCE",
            "직전 12개월 상여금과 퇴직 전 확정 연차수당의 자료 또는 0원 근거를 입력하세요.",
        ));
    }
    let ordinary = evidence
        .ordinary_daily_wage
        .as_ref()
        .and_then(|row| cents(&row.amount))
        .unwrap_or(0);
    if ordinary == 0 {
        base.issues.push(SeveranceIssue::new(
            "ORDINARY_WAGE_EVIDENCE",
            "확인된 1일 통상임금과 산정 근거를 입력하세요.",
        ));
    }
    let Some((bonus, leave)) = annual.filter(|_| base.issues.is_empty()) else {
        return;
    };
    let before: i128 = rows.iter().filter_map(|r| won(&r.amount)).sum();
    let excluded: i128 = excluded_for_row.values().sum();
    let bonus = won(&bonus.amount).unwrap_or(0);
    let leave = won(&leave.amount).unwrap_or(0);
    let numerator = (before - excluded) * 4 + bonus + leave;
    let denominator = i128::from(average_days) * 4;
    if numerator == 0 {
        base.issues.push(SeveranceIssue::new(
            "ZERO_WAGE_EVIDENCE",
            "산입 임금이 0원입니다. 미지급 임금과 평균임금 특례를 확인하세요.",
        ));
        return;
    }
    let use_ordinary = ordinary * denominator > numerator * 100;
    let (daily, divisor) = if use_ordinary {
        (ordinary, 100)
    } else {
        (numerator, denominator)
    };
    let gross = (daily * 30 * i128::from(service_days) + divisor * 365 - 1) / (divisor * 365);
    base.status = "CALCULATED".into();
    base.excluded_days = Some(excluded_days);
    base.average_days = Some(average_days);
    base.ordinary_period_wages = Some(before.to_string());
    base.excluded_wages = Some(excluded.to_string());
    base.bonus_included = Some(fixed_two(bonus, 4));
    base.annual_leave_allowance_included = Some(fixed_two(leave, 4));
    base.average_daily_wage = Some(fixed_two(numerator, denominator));
    base.ordinary_daily_wage = Some(fixed_two(ordinary, 100));
    base.basis = Some(if use_ordinary { "ORDINARY" } else { "AVERAGE" }.to_owned());
    base.gross_won = Some(gross.to_string());
}

pub fn calculate_severance(
    hire: &str,
    last: &str,
    evidence: &SeveranceEvidence,
) -> SeveranceResult {
    let event = work_date(last).then(|| shift_day(last, 1));
    let window = derive_severance_window(last);
    let mut base = SeveranceResult {
        status: "REVIEW_REQUIRED".into(),
        rule_version: RULE_VERSION.into(),
        event_date: event.clone(),
        period_start: window.as_ref().map(|w| w.period_start.clone()),
        period_end: window.as_ref().map(|w| w.period_end.clone()),
        base_days: window.as_ref().map(|w| w.base_days),
        ..Default::default()
    };
    let Some(event) = event.filter(|day| work_date(hire) && work_date(day) && hire < day.as_str())
    else {
        base.issues.push(SeveranceIssue::new(
            "EMPLOYMENT_DATES",
            "입사일과 근로관계 마지막 날짜를 확인하세요.",
        ));
        return base;
    };
    let total = distance(hire, &event);
    base.total_service_days = Some(total);
    if !evidence.valid(false) {
        base.issues.push(SeveranceIssue::new(
            "INVALID_EVIDENCE",
            "퇴직금의 입력 금액과 증빙 형식을 확인하세요.",
        ));
        return base;
    }
    if evidence.plan != "STATUTORY" {
        base.issues.push(SeveranceIssue::new(
            "PLAN_REVIEW",
            "확인된 일반 퇴직금제도만 계산할 수 있습니다.",
        ));
    }
    if !evidence.continuity_confirmed || evidence.service_evidence_ref.is_none() {
        base.issues.push(SeveranceIssue::new(
            "SERVICE_EVIDENCE",
            "계속근로, 사유일, 중간정산 이력의 확인 근거를 입력하세요.",
        ));
    }
    if !evidence.stable_working_hours || evidence.scheduled_minutes4_weeks.is_none() {
        base.issues.push(SeveranceIssue::new(
            "WORK_HOURS_EVIDENCE",
            "산입할 근속기간의 약정 소정근로시간을 확인하세요.",
        ));
    }
    if !base.issues.is_empty() {
        return base;
    }
    let (excluded, full_year) = match service_exclusion_days(hire, last, &event, evidence) {
        Ok(value) => value,
        Err(err) => {
            base.issues.push(err);
            return base;
        }
    };
    let days = total - excluded;
    base.service_days = Some(days);
    base.service_excluded_days = Some(excluded);
    if event < anniversary(hire) || days < 365 {
        base.status = "INELIGIBLE".into();
        base.gross_won = Some("0".into());
        base.issues.push(SeveranceIssue::new(
            "SERVICE_UNDER_YEAR",
            "확인된 산입 계속근로기간이 달력 기준 1년 미만입니다.",
        ));
    } else if excluded > 0 && days == 365 && !full_year {
        base.issues.push(SeveranceIssue::new(
            "SERVICE_YEAR_BOUNDARY",
            "제외기간 산입 후 365일인 분리 구간의 1년 자격을 확인하세요.",
        ));
    } else if evidence.scheduled_minutes4_weeks.is_some_and(|v| v < 3600) {
        base.status = "INELIGIBLE".into();
        base.gross_won = Some("0".into());
        base.issues.push(SeveranceIssue::new(
            "HOURS_UNDER_THRESHOLD",
            "확인된 4주 평균 주 소정근로시간이 15시간 미만입니다.",
        ));
    } else if let Some(window) = window {
        wages(&mut base, &window, evidence, days);
    } else {
        base.issues.push(SeveranceIssue::new(
            "CALENDAR_BOUNDARY",
            "직전 3개월에 같은 일자가 없는 월말 경계의 산정기간을 확인하세요.",
        ));
    }
    base
}

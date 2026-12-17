//! TS `packages/core/leave-accrual.ts`의 입사일 기준 법정 연차 발생 규칙.
use ax_kernel::validate::{is_iso_date, js_trim};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{attendance::parse_date, day_work::shift_day};

pub const RULE_VERSION: &str = "KR-LSA60-2026-12-08-v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualKind)]
pub enum Kind {
    FirstYearMonthly,
    Annual,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::FirstYearMonthly => "FIRST_YEAR_MONTHLY",
            Self::Annual => "ANNUAL",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualEligibility)]
pub enum Eligibility {
    Applicable,
    Excluded,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualReviewCondition)]
pub enum ReviewCondition {
    NonstandardCalendar,
    ContinuityUncertain,
    SuspendedWorkObligation,
    VariableHours,
    TransitionRule,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualDeemedKind)]
pub enum DeemedKind {
    WorkInjury,
    Maternity,
    StatutoryChildcareLeave,
    ChildcareShortWork,
    PregnancyShortWork,
}

// Zod optional은 키 생략만 허용하고 명시한 null은 거부한다.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<T>, D::Error> {
    T::deserialize(de).map(Some)
}

fn reference<'de, D: Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    Ok(js_trim(&String::deserialize(de)?).to_owned())
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = LeaveAccrualDeemedEvidence)]
pub struct DeemedEvidence {
    pub kind: DeemedKind,
    #[schema(minimum = 1, maximum = 31)]
    pub days: i32,
    #[serde(deserialize_with = "reference")]
    #[schema(min_length = 1, max_length = 160)]
    pub reference: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(nullable = false, format = Date)]
    pub started_on: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = LeaveAccrualMonth)]
pub struct Month {
    #[schema(format = Date)]
    pub period_start: String,
    #[schema(format = Date)]
    pub period_end: String,
    #[schema(minimum = 0, maximum = 31)]
    pub scheduled_days: i32,
    #[schema(minimum = 0, maximum = 31)]
    pub attended_days: i32,
    #[schema(minimum = 0, maximum = 31)]
    pub deemed_days: i32,
    #[schema(minimum = 0, maximum = 31)]
    pub confirmed_absent_days: i32,
    #[schema(minimum = 0, maximum = 31)]
    pub unconfirmed_days: i32,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(nullable = false, max_items = 31)]
    pub deemed_evidence: Option<Vec<DeemedEvidence>>,
}

fn work_date(date: &str) -> bool {
    is_iso_date(date) && ("1900-01-01"..="9998-12-31").contains(&date)
}

impl Month {
    pub fn valid(&self) -> bool {
        let evidence = self.deemed_evidence.as_deref().unwrap_or_default();
        work_date(&self.period_start)
            && work_date(&self.period_end)
            && [
                self.scheduled_days,
                self.attended_days,
                self.deemed_days,
                self.confirmed_absent_days,
                self.unconfirmed_days,
            ]
            .into_iter()
            .all(|days| (0..=31).contains(&days))
            && evidence.len() <= 31
            && evidence.iter().all(|entry| {
                (1..=31).contains(&entry.days)
                    && (1..=160).contains(&entry.reference.chars().count())
                    && entry.started_on.as_deref().is_none_or(work_date)
            })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(tag = "kind", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
#[schema(as = LeaveAccrualSchedule)]
pub enum Schedule {
    FullTime {
        #[serde(rename = "standardDailyMinutes")]
        #[schema(minimum = 1, maximum = 480)]
        standard_daily_minutes: i32,
    },
    PartTime {
        #[serde(rename = "scheduledMinutes4Weeks")]
        #[schema(minimum = 1, maximum = 40320)]
        scheduled_minutes4_weeks: i32,
        #[serde(rename = "referenceMinutes4Weeks")]
        #[schema(minimum = 1, maximum = 40320)]
        reference_minutes4_weeks: i32,
    },
    Unknown {},
}

impl Schedule {
    pub fn valid(&self) -> bool {
        match self {
            Self::FullTime {
                standard_daily_minutes,
            } => (1..=480).contains(standard_daily_minutes),
            Self::PartTime {
                scheduled_minutes4_weeks,
                reference_minutes4_weeks,
            } => {
                (1..=40320).contains(scheduled_minutes4_weeks)
                    && (1..=40320).contains(reference_minutes4_weeks)
            }
            Self::Unknown {} => true,
        }
    }
}

// 검토 버전 해시에 쓰는 accrual.ts의 input 객체 순서다.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
#[schema(as = LeaveAccrualInput)]
pub struct Input {
    pub kind: Kind,
    #[schema(minimum = 1, maximum = 100)]
    pub cycle: i32,
    #[schema(format = Date)]
    pub hire_date: String,
    #[schema(format = Date)]
    pub as_of: String,
    pub eligibility: Eligibility,
    pub schedule: Schedule,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    #[schema(required)]
    pub employed_on_grant_date: Option<bool>,
    #[schema(max_items = 12)]
    pub months: Vec<Month>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schema(nullable = false, max_items = 5)]
    pub review_conditions: Option<Vec<ReviewCondition>>,
}

impl Input {
    pub fn valid(&self) -> bool {
        valid_cycle(self.kind, self.cycle)
            && work_date(&self.hire_date)
            && work_date(&self.as_of)
            && self.schedule.valid()
            && self.months.len() <= 12
            && self.months.iter().all(Month::valid)
            && self.review_conditions.as_ref().is_none_or(|c| c.len() <= 5)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualPeriod)]
pub struct Period {
    pub period_start: String,
    pub period_end: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualWindow)]
pub struct Window {
    pub period_start: String,
    pub period_end: String,
    pub valid_from: String,
    pub valid_through: String,
    pub assessment_months: Vec<Period>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualStatus)]
pub enum Status {
    Eligible,
    Future,
    Expired,
    NoEntitlement,
    ReviewRequired,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualReason)]
pub struct Reason {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false, format = Date)]
    pub period_start: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualResult)]
pub struct AccrualResult {
    pub kind: Kind,
    pub cycle: i32,
    pub rule_version: String,
    #[schema(required, format = Date)]
    pub period_start: Option<String>,
    #[schema(required, format = Date)]
    pub period_end: Option<String>,
    #[schema(required, format = Date)]
    pub valid_from: Option<String>,
    #[schema(required, format = Date)]
    pub valid_through: Option<String>,
    pub status: Status,
    #[schema(required)]
    pub days: Option<i32>,
    #[schema(required)]
    pub minutes: Option<i32>,
    #[schema(required)]
    pub scheduled_days: Option<i32>,
    #[schema(required)]
    pub attended_days: Option<i32>,
    #[schema(required)]
    pub deemed_days: Option<i32>,
    #[schema(required)]
    pub confirmed_absent_days: Option<i32>,
    #[schema(required)]
    pub unconfirmed_days: Option<i32>,
    #[schema(required)]
    pub qualifying_months: Option<i32>,
    pub reasons: Vec<Reason>,
}

fn valid_cycle(kind: Kind, cycle: i32) -> bool {
    (1..=100).contains(&cycle) && (kind != Kind::FirstYearMonthly || cycle <= 11)
}

pub fn derive_window(hire_date: &str, kind: Kind, cycle: i32) -> Option<Window> {
    if !work_date(hire_date) || !valid_cycle(kind, cycle) {
        return None;
    }
    let hire = parse_date(hire_date)?;
    let (length, expiry) = match kind {
        Kind::FirstYearMonthly => (1, 12),
        Kind::Annual => (12, (cycle + 1) * 12),
    };
    if hire.day() > 28 || hire.year() + expiry / 12 > 9998 {
        return None;
    }
    let anniversary = |offset| {
        let month = i32::from(u8::from(hire.month())) - 1 + offset;
        format!(
            "{:04}-{:02}-{:02}",
            hire.year() + month / 12,
            month % 12 + 1,
            hire.day()
        )
    };
    let due = cycle * length;
    let assessment_months = (due - length..due)
        .map(|offset| Period {
            period_start: anniversary(offset),
            period_end: shift_day(&anniversary(offset + 1), -1),
        })
        .collect();
    Some(Window {
        period_start: anniversary(due - length),
        period_end: shift_day(&anniversary(due), -1),
        valid_from: anniversary(due),
        valid_through: shift_day(&anniversary(expiry), -1),
        assessment_months,
    })
}

fn reason(code: &str, message: &str) -> Reason {
    Reason {
        code: code.to_owned(),
        message: message.to_owned(),
        period_start: None,
    }
}

impl ReviewCondition {
    fn reason(self) -> Reason {
        match self {
            Self::NonstandardCalendar => reason(
                "NONSTANDARD_CALENDAR",
                "회계연도 또는 사업장별 별도 발생 기준을 확인하세요.",
            ),
            Self::ContinuityUncertain => reason(
                "CONTINUITY_UNCERTAIN",
                "재입사, 계약 갱신 또는 고용 승계 구간의 계속근로 여부를 확인하세요.",
            ),
            Self::SuspendedWorkObligation => reason(
                "SUSPENDED_WORK_OBLIGATION",
                "약정 휴직, 휴업 등 근로제공 의무가 정지된 기간을 확인하세요.",
            ),
            Self::VariableHours => reason(
                "VARIABLE_HOURS",
                "산정기간 중 근로시간 변경과 단시간 비교 기준을 확인하세요.",
            ),
            Self::TransitionRule => reason(
                "TRANSITION_RULE",
                "법령 시행일 전후에 걸친 적용 기준을 확인하세요.",
            ),
        }
    }
}

fn verify_month(month: &Month, reasons: &mut Vec<Reason>) {
    let mut report = |code, message| {
        reasons.push(Reason {
            period_start: Some(month.period_start.clone()),
            ..reason(code, message)
        })
    };
    let span = parse_date(&month.period_start)
        .zip(parse_date(&month.period_end))
        .map_or(0, |(start, end)| (end - start).whole_days() + 1);
    let counts = [
        month.attended_days,
        month.deemed_days,
        month.confirmed_absent_days,
        month.unconfirmed_days,
    ];
    if counts.iter().any(|&days| days < 0)
        || i64::from(month.scheduled_days) > span
        || counts.iter().sum::<i32>() != month.scheduled_days
    {
        report(
            "ATTENDANCE_PARTITION",
            "소정근로일과 실제 출근, 간주 출근, 확인 결근, 미확인 일수를 대사하세요.",
        );
    }
    if month.unconfirmed_days > 0 {
        report(
            "ATTENDANCE_UNCONFIRMED",
            "누락 타각, 정정 대기 또는 사유 미확인 근무일을 확인하세요.",
        );
    }
    if month.scheduled_days == 0 {
        report(
            "NO_SCHEDULED_DAYS",
            "소정근로일이 없는 평가 월의 사유와 적용 근거를 확인하세요.",
        );
    }
    let evidence = month.deemed_evidence.as_deref().unwrap_or_default();
    if evidence.iter().map(|entry| entry.days).sum::<i32>() != month.deemed_days
        || evidence.iter().any(|entry| {
            js_trim(&entry.reference).is_empty()
                || entry
                    .started_on
                    .as_ref()
                    .is_some_and(|date| date > &month.period_end)
        })
    {
        report(
            "DEEMED_EVIDENCE",
            "간주 출근 일수의 법정 사유와 증빙을 대사하세요.",
        );
    }
    if evidence.iter().any(|entry| {
        matches!(
            entry.kind,
            DeemedKind::ChildcareShortWork | DeemedKind::PregnancyShortWork
        ) && entry
            .started_on
            .as_deref()
            .is_none_or(|date| date < "2025-02-23")
    }) {
        report(
            "REDUCTION_TRANSITION",
            "육아기/임신기 단축의 시작일과 시행일 적용 근거를 확인하세요.",
        );
    }
}

impl AccrualResult {
    fn no_entitlement(mut self, code: &str, message: &str) -> Self {
        self.status = Status::NoEntitlement;
        self.days = Some(0);
        self.minutes = Some(0);
        self.reasons = vec![reason(code, message)];
        self
    }
}

pub fn calculate(input: &Input) -> AccrualResult {
    let mut result = AccrualResult {
        kind: input.kind,
        cycle: input.cycle,
        rule_version: RULE_VERSION.to_owned(),
        period_start: None,
        period_end: None,
        valid_from: None,
        valid_through: None,
        status: Status::ReviewRequired,
        days: None,
        minutes: None,
        scheduled_days: None,
        attended_days: None,
        deemed_days: None,
        confirmed_absent_days: None,
        unconfirmed_days: None,
        qualifying_months: None,
        reasons: Vec::new(),
    };
    let reasons = &mut result.reasons;
    let Some(window) = derive_window(&input.hire_date, input.kind, input.cycle) else {
        reasons.push(reason(
            "CALENDAR_BOUNDARY",
            "월말/윤일 입사 또는 지원하지 않는 평가 회차의 계산 기준을 확인하세요.",
        ));
        return result;
    };
    result.period_start = Some(window.period_start);
    result.period_end = Some(window.period_end);
    result.valid_from = Some(window.valid_from.clone());
    result.valid_through = Some(window.valid_through.clone());
    if input.as_of < window.valid_from {
        result.status = Status::Future;
        reasons.push(reason(
            "GRANT_NOT_DUE",
            "근로기간을 마친 다음 날이 아직 되지 않았습니다.",
        ));
        return result;
    }
    if window.valid_from.as_str() < "2021-12-16" {
        reasons.push(reason(
            "HISTORICAL_RULE_REVIEW",
            "2021-12-16 이전 발생분에는 그 당시 적용 기준을 확인하세요.",
        ));
        return result;
    }
    if input.eligibility == Eligibility::Excluded {
        return result.no_entitlement("NOT_APPLICABLE", "확인된 법정 연차 적용 범위 밖입니다.");
    }
    if input.employed_on_grant_date == Some(false) {
        return result.no_entitlement(
            "EMPLOYMENT_ENDED",
            "산정기간을 마친 다음 날 근로관계가 존속하지 않았습니다.",
        );
    }

    let conditions = input.review_conditions.as_deref().unwrap_or_default();
    for (index, condition) in conditions.iter().enumerate() {
        if !conditions[..index].contains(condition) {
            reasons.push(condition.reason());
        }
    }
    if input.eligibility == Eligibility::Unknown {
        reasons.push(reason(
            "APPLICABILITY_UNCONFIRMED",
            "법정 연차 적용 사업장 또는 근로자 여부를 확인하세요.",
        ));
    }
    if input.employed_on_grant_date.is_none() {
        reasons.push(reason(
            "EMPLOYMENT_UNCONFIRMED",
            "발생일의 근로관계 존속 여부를 확인하세요.",
        ));
    }
    let unconfirmed = match input.schedule {
        Schedule::Unknown {} => true,
        Schedule::PartTime {
            scheduled_minutes4_weeks,
            reference_minutes4_weeks,
        } => {
            scheduled_minutes4_weeks >= reference_minutes4_weeks || reference_minutes4_weeks > 9600
        }
        Schedule::FullTime { .. } => false,
    };
    if unconfirmed {
        reasons.push(reason(
            "SCHEDULE_UNCONFIRMED",
            "안정된 약정 소정근로시간과 비교 통상 근로자의 시간을 확인하세요.",
        ));
    }
    if reasons.is_empty()
        && let Schedule::PartTime {
            scheduled_minutes4_weeks,
            ..
        } = input.schedule
        && scheduled_minutes4_weeks < 4 * 15 * 60
    {
        return result.no_entitlement(
            "UNDER_15_HOURS",
            "확인된 4주 평균 주 소정근로시간이 15시간 미만입니다.",
        );
    }

    let mut months: Vec<_> = input.months.iter().collect();
    months.sort_by_key(|month| &month.period_start);
    if months.len() != window.assessment_months.len()
        || months
            .iter()
            .zip(&window.assessment_months)
            .any(|(m, expected)| {
                m.period_start != expected.period_start || m.period_end != expected.period_end
            })
    {
        reasons.push(reason(
            "ASSESSMENT_MONTHS",
            "입사일 기준 평가 구간의 모든 월별 출근 증빙이 필요합니다.",
        ));
        return result;
    }
    for month in &months {
        verify_month(month, reasons);
    }
    let scheduled = months.iter().map(|m| m.scheduled_days).sum::<i32>();
    let attended = months.iter().map(|m| m.attended_days).sum::<i32>();
    let deemed = months.iter().map(|m| m.deemed_days).sum::<i32>();
    result.scheduled_days = Some(scheduled);
    result.attended_days = Some(attended);
    result.deemed_days = Some(deemed);
    result.confirmed_absent_days = Some(months.iter().map(|m| m.confirmed_absent_days).sum());
    result.unconfirmed_days = Some(months.iter().map(|m| m.unconfirmed_days).sum());
    if !reasons.is_empty() {
        return result;
    }
    let qualifying = months
        .iter()
        .filter(|m| m.scheduled_days > 0 && m.attended_days + m.deemed_days == m.scheduled_days)
        .count() as i32;
    result.qualifying_months = Some(qualifying);
    let meets_threshold = (attended + deemed) * 5 >= scheduled * 4;
    if input.kind == Kind::Annual && input.cycle == 1 && !meets_threshold {
        reasons.push(reason(
            "FIRST_YEAR_MONTHLY_RECONCILIATION",
            "첫해 출근율이 80% 미만입니다. 개근월과 첫해 월연차 기부여분을 대사하세요.",
        ));
        return result;
    }
    let days = if input.kind == Kind::Annual && meets_threshold {
        (15 + (input.cycle - 1) / 2).min(25)
    } else {
        qualifying
    };
    if days == 0 {
        return result.no_entitlement(
            "NO_QUALIFYING_MONTHS",
            "산정기간에 개근 요건을 충족한 월이 없습니다.",
        );
    }
    result.days = Some(days);
    result.minutes = Some(match input.schedule {
        Schedule::FullTime {
            standard_daily_minutes,
        } => days * standard_daily_minutes,
        Schedule::PartTime {
            scheduled_minutes4_weeks,
            reference_minutes4_weeks,
        } => {
            ((days * scheduled_minutes4_weeks * 8 + reference_minutes4_weeks - 1)
                / reference_minutes4_weeks)
                * 60
        }
        Schedule::Unknown {} => return result,
    });
    if input.as_of > window.valid_through {
        result.status = Status::Expired;
        reasons.push(reason(
            "STANDARD_USAGE_ENDED",
            "일반 사용기간이 지났습니다. 사용자 귀책과 미사용 수당은 난외 검토 대상입니다.",
        ));
    } else {
        result.status = Status::Eligible;
    }
    result
}

//! 연차 사용촉진 일정, 요건과 미사용 근거. TS packages/core/leave-promotion.ts.
use crate::{attendance::parse_date, day_work::shift_day};
use serde::Serialize;
use utoipa::ToSchema;

pub const RULE_VERSION: &str = "KR-LSA61-2026-12-10-v1";

#[derive(Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeavePromotionRule {
    Annual,
    FirstYear,
    FirstYearLate,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeavePromotionSchedule {
    pub rule: LeavePromotionRule,
    #[schema(format = Date)]
    pub first_start: String,
    #[schema(format = Date)]
    pub first_end: String,
    #[schema(format = Date)]
    pub second_deadline: String,
    #[schema(format = Date)]
    pub expires_on: String,
}

fn months_before(day: &str, months: i32) -> String {
    let Some(date) = parse_date(day) else {
        return day.to_owned();
    };
    let ordinal = date.year() * 12 + i32::from(u8::from(date.month())) - 1 - months;
    let year = ordinal.div_euclid(12);
    let month = (ordinal.rem_euclid(12) + 1) as u8;
    let last = time::Month::try_from(month).map_or(date.day(), |m| m.length(year));
    format!("{year:04}-{month:02}-{:02}", date.day().min(last))
}

pub fn schedule(kind: &str, valid_from: &str, valid_through: &str) -> LeavePromotionSchedule {
    // 만료 다음 날 0시를 기준으로 월 단위로 거슬러 계산한다.
    let end = shift_day(valid_through, 1);
    let annual = kind == "ANNUAL";
    let start = months_before(&end, if annual { 6 } else { 3 });
    let late = !annual && valid_from > shift_day(&start, 9).as_str();
    let (rule, first_start, second_deadline) = if annual {
        (
            LeavePromotionRule::Annual,
            start,
            shift_day(&months_before(&end, 2), -1),
        )
    } else if late {
        (
            LeavePromotionRule::FirstYearLate,
            months_before(&end, 1),
            shift_day(&end, -11),
        )
    } else {
        (
            LeavePromotionRule::FirstYear,
            start,
            shift_day(&months_before(&end, 1), -1),
        )
    };
    LeavePromotionSchedule {
        rule,
        first_end: shift_day(&first_start, if late { 4 } else { 9 }),
        first_start,
        second_deadline,
        expires_on: valid_through.to_owned(),
    }
}

pub fn plan_due_on(issued_on: &str) -> String {
    shift_day(issued_on, 10)
}

pub fn second_window_start(plan_due_on: &str, submitted_on: Option<&str>) -> String {
    submitted_on.map_or_else(|| shift_day(plan_due_on, 1), str::to_owned)
}

#[derive(Debug, Clone, Copy)]
pub struct PlanState {
    pub on_time: bool,
    pub minutes: i32,
    pub remaining_minutes: i32,
}

impl PlanState {
    fn covers(self) -> bool {
        self.on_time && self.minutes >= self.remaining_minutes
    }
}

pub fn second_required_minutes(remaining: i32, plan: Option<PlanState>) -> i32 {
    (remaining - plan.filter(|p| p.on_time).map_or(0, |p| p.minutes)).max(0)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeavePromotionStatus {
    NotStarted,
    InProgress,
    Met,
    NotMet,
}

pub fn assess(
    schedule: &LeavePromotionSchedule,
    today: &str,
    first_in_window: Option<bool>,
    plan: Option<PlanState>,
    second_in_window: Option<bool>,
) -> LeavePromotionStatus {
    use LeavePromotionStatus::*;
    match first_in_window {
        None if today <= schedule.first_end.as_str() => NotStarted,
        None | Some(false) => NotMet,
        Some(true) if plan.is_some_and(PlanState::covers) => Met,
        Some(true) => match second_in_window {
            Some(true) => Met,
            None if today <= schedule.second_deadline.as_str() => InProgress,
            _ => NotMet,
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum LeavePromotionAction {
    FirstUpcoming,
    FirstDue,
    FirstLate,
    AwaitPlan,
    SecondDue,
    SecondLate,
    Complete,
    NoBalance,
    Expired,
}

impl LeavePromotionAction {
    pub fn is_due(self) -> bool {
        use LeavePromotionAction::*;
        matches!(
            self,
            FirstDue | FirstLate | AwaitPlan | SecondDue | SecondLate
        )
    }
}

/// 1차 통지에는 DB 제약에 따라 반드시 계획 기한이 있다.
pub fn next_action(
    schedule: &LeavePromotionSchedule,
    today: &str,
    remaining: i32,
    plan_due_on: Option<&str>,
    plan: Option<PlanState>,
    second: bool,
) -> (LeavePromotionAction, Option<String>) {
    use LeavePromotionAction::*;
    if today > schedule.expires_on.as_str() {
        return (Expired, None);
    }
    if second || plan.is_some_and(PlanState::covers) {
        return (Complete, None);
    }
    let Some(due) = plan_due_on else {
        return if remaining <= 0 {
            (NoBalance, None)
        } else if today < schedule.first_start.as_str() {
            (FirstUpcoming, Some(schedule.first_end.clone()))
        } else if today <= schedule.first_end.as_str() {
            (FirstDue, Some(schedule.first_end.clone()))
        } else {
            (FirstLate, None)
        };
    };
    if plan.is_none() && today <= due {
        (AwaitPlan, Some(due.to_owned()))
    } else if today <= schedule.second_deadline.as_str() {
        (SecondDue, Some(schedule.second_deadline.clone()))
    } else {
        (SecondLate, None)
    }
}

#[derive(Debug, PartialEq)]
pub struct ExpiryBasis {
    pub unused_minutes: i32,
    pub unused_days: Option<f64>,
    pub payout_required: Option<bool>,
}

pub fn remaining_minutes(minutes: i32, offset: i32, used: i64, pending: i64) -> i32 {
    (i64::from(minutes) - i64::from(offset) - used - pending).max(0) as i32
}

pub fn expiry_basis(
    minutes: i32,
    offset: i32,
    used: i64,
    pending: i64,
    daily: Option<i32>,
    status: LeavePromotionStatus,
) -> ExpiryBasis {
    let unused_minutes = remaining_minutes(minutes, offset, used, pending);
    ExpiryBasis {
        unused_minutes,
        unused_days: daily
            .filter(|&d| d != 0)
            .map(|d| (f64::from(unused_minutes) / f64::from(d) * 1000.0).round() / 1000.0),
        payout_required: (pending <= 0)
            .then_some(unused_minutes > 0 && status != LeavePromotionStatus::Met),
    }
}

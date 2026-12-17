//! 배정 기간의 실적과 달력 월별, 합의 기산일별 검토. TS core/work-regimes.ts.
use super::{
    Assignment, Fact, Issue, MAX_PERIOD_DAYS, Options, PlanDay, REST_MINUTES, Resolution,
    Settlement, Slice, Totals, core_window_issue, date_time, day_count, invalid_plan_day,
    is_selective_work_regime, issue, needs_rest, reference, reference_excess, validate_work_regime,
    work_regime_month_end, work_regime_plan_minutes,
};
use crate::{
    attendance::parse_instant,
    day_work::{month_end, shift_day, week_start},
};
use ax_kernel::validate::js_trim;
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry};

struct Evidence<'a> {
    plans: BTreeMap<&'a str, &'a PlanDay>,
    facts: BTreeMap<&'a str, &'a Fact>,
    as_of: &'a str,
}

impl Evidence<'_> {
    fn planned(&self, date: &str) -> i64 {
        self.plans
            .get(date)
            .map_or(0, |plan| work_regime_plan_minutes(plan))
    }

    // 급여용 유급 부재와 근태에서 승인된 휴가를 별도로 합산한다.
    fn summarize(&self, from: &str, to: &str, month: Option<String>) -> Slice {
        let span = day_count(from, to);
        let days = if (1..=MAX_PERIOD_DAYS).contains(&span) {
            span
        } else {
            0
        };
        let mut complete = days > 0 && self.as_of > to;
        let mut totals = Totals::default();
        for offset in 0..days {
            let date = shift_day(from, offset);
            let planned = self.planned(&date);
            totals.planned_minutes += planned;
            let Some(fact) = self
                .facts
                .get(date.as_str())
                .filter(|f| date.as_str() <= self.as_of && f.status == "CONFIRMED")
            else {
                complete = false;
                continue;
            };
            totals.actual_minutes += fact.actual_minutes;
            totals.paid_absence_minutes += fact.paid_absence_minutes;
            totals.approved_absence_minutes += fact
                .approved_absence_minutes
                .unwrap_or(fact.paid_absence_minutes);
            totals.planned_day_excess_minutes += (fact.actual_minutes - planned).max(0);
        }
        totals.credited_minutes = totals.actual_minutes + totals.paid_absence_minutes;
        totals.reference_minutes = reference(days);
        totals.reference_excess_minutes = reference_excess(totals.actual_minutes, days);
        Slice {
            totals,
            complete,
            from: from.to_owned(),
            to: to.to_owned(),
            month,
        }
    }

    fn check_days(&self, a: &Assignment, from: &str, to: &str, issues: &mut Vec<Issue>) {
        let selective = is_selective_work_regime(&a.kind);
        let check_rest = needs_rest(a);
        let flex = a.flex_window.as_ref().filter(|_| selective);
        let core = a.core_window.as_ref().filter(|_| selective);
        let mut weekly = BTreeMap::<String, i64>::new();
        let mut previous_last = None;
        let mut missing = None;
        let mut pending = None;
        for offset in 0..day_count(from, to.min(self.as_of)) {
            let date = shift_day(from, offset);
            let Some(fact) = self.facts.get(date.as_str()) else {
                missing.get_or_insert(date);
                previous_last = None;
                continue;
            };
            if fact.status != "CONFIRMED" {
                pending.get_or_insert(date);
                previous_last = None;
                continue;
            }
            let scheduled = self.planned(&date);
            let approved = fact
                .approved_absence_minutes
                .unwrap_or(0)
                .max(fact.paid_absence_minutes);
            let first = fact.first.as_deref().filter(|s| !s.is_empty());
            let last = fact.last.as_deref().filter(|s| !s.is_empty());
            let times = first
                .and_then(parse_instant)
                .zip(last.and_then(parse_instant));
            if (first.is_some() || last.is_some())
                && times.is_none_or(|(start, end)| {
                    start >= end
                        || start < date_time(&date, "00:00")
                        || end > date_time(&shift_day(&date, 1), "00:00")
                        || fact.actual_minutes * 60_000 > end - start
                })
            {
                issues.push(issue(
                    "FACT_TIME_INVALID",
                    "타각 날짜와 확정 실근로 시간을 대사할 수 없습니다.",
                    Some(&date),
                    "BLOCKING",
                ));
                previous_last = None;
                continue;
            }
            if approved > scheduled || fact.actual_minutes + approved > 1440 {
                issues.push(issue(
                    "ATTENDANCE_OVERLAP",
                    "실근로와 유급 부재의 겹침 또는 인정 시간을 확인하세요.",
                    Some(&date),
                    "BLOCKING",
                ));
            }
            if scheduled > approved && fact.actual_minutes == 0 {
                issues.push(issue(
                    "PLANNED_DAY_NO_TIME",
                    "계획 근무일에 확정 근로 또는 유급 부재 시간이 없습니다.",
                    Some(&date),
                    "BLOCKING",
                ));
            }
            if let (Some(window), Some(plan)) = (core, self.plans.get(date.as_str()))
                && let Some(problem) = core_window_issue(window, plan, fact, approved)
            {
                issues.push(problem);
            }
            if !selective {
                *weekly.entry(week_start(&date)).or_default() += fact.actual_minutes - scheduled;
            }
            if fact.actual_minutes == 0 || (!check_rest && flex.is_none()) {
                continue;
            }
            let Some((start, end)) = times else {
                issues.push(issue(
                    if check_rest {
                        "REST_EVIDENCE_MISSING"
                    } else {
                        "WINDOW_EVIDENCE_MISSING"
                    },
                    "연속 휴식 또는 선택근무 시간대를 확인할 출퇴근 시간이 없습니다.",
                    Some(&date),
                    "BLOCKING",
                ));
                previous_last = None;
                continue;
            };
            if check_rest && previous_last.is_some_and(|last| start - last < REST_MINUTES * 60_000)
            {
                issues.push(issue(
                    "ACTUAL_REST",
                    "기록상 다음 근무까지 연속 휴식 11시간이 부족합니다.",
                    Some(&date),
                    "REVIEW",
                ));
            }
            previous_last = Some(end);
            if let Some(window) = flex
                && (start < date_time(&date, &window.start) || end > date_time(&date, &window.end))
            {
                issues.push(issue(
                    "ACTUAL_WINDOW_REVIEW",
                    "기록상 선택근무 합의 시간대를 벗어나 근로 여부를 검토하세요.",
                    Some(&date),
                    "REVIEW",
                ));
            }
        }
        for (week, extra) in weekly {
            if extra > 12 * 60 {
                issues.push(issue(
                    "WEEKLY_EXTENSION_REVIEW",
                    "계획 대비 주별 초과 실근로가 12시간을 넘었습니다.",
                    Some(&week),
                    "REVIEW",
                ));
            }
        }
        if let Some(date) = missing {
            issues.push(issue(
                "MISSING_FACT",
                "누락된 일별 시간 기록이 있습니다.",
                Some(&date),
                "BLOCKING",
            ));
        }
        if let Some(date) = pending {
            issues.push(issue(
                "PENDING_FACT",
                "확정되지 않은 일별 시간 기록이 있습니다.",
                Some(&date),
                "BLOCKING",
            ));
        }
    }
}

pub fn calculate_work_regime_settlement(
    a: &Assignment,
    facts: &[Fact],
    options: &Options,
) -> Settlement {
    let mut issues = validate_work_regime(a);
    let from = options.effective_from.as_deref().unwrap_or("").max(&a.from);
    let to = options
        .effective_to
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(&a.to)
        .min(&a.to);
    let short = from != a.from || to != a.to;
    let selective = is_selective_work_regime(&a.kind);
    if short {
        issues.push(issue(
            "SHORT_EMPLOYMENT",
            "배정 기간과 실제 적용 기간이 달라 단축 기간의 정산 근거를 검토하세요.",
            None,
            if selective { "REVIEW" } else { "NOTICE" },
        ));
    }
    if options.changed_during_period {
        issues.push(issue(
            "MID_PERIOD_CHANGE",
            "기간 중 근무제 또는 소속 변경 이력을 검토하세요.",
            None,
            if options.verified_change_boundary && short {
                "REVIEW"
            } else {
                "BLOCKING"
            },
        ));
    }
    let mut evidence = Evidence {
        plans: BTreeMap::new(),
        facts: BTreeMap::new(),
        as_of: &options.as_of,
    };
    for day in &a.days {
        if !invalid_plan_day(day) {
            evidence.plans.entry(&day.date).or_insert(day);
        }
    }
    for fact in facts {
        let date = fact.date.as_str();
        if date < from || date > to {
            issues.push(issue(
                "FACT_OUTSIDE_PERIOD",
                "실제 적용 기간 외 실적을 확인하세요.",
                Some(date),
                "BLOCKING",
            ));
        } else if let Entry::Vacant(slot) = evidence.facts.entry(date) {
            slot.insert(fact);
        } else {
            issues.push(issue(
                "DUPLICATE_FACT",
                "같은 날짜의 실적이 중복되었습니다.",
                Some(date),
                "BLOCKING",
            ));
        }
    }
    let span = day_count(from, to);
    let valid = (1..=MAX_PERIOD_DAYS).contains(&span);
    let mut period_months = Vec::new();
    let mut monthly_reviews = Vec::new();
    if valid {
        let mut date = from.to_owned();
        while date.as_str() <= to {
            let end = month_end(&date);
            let last = end.as_str().min(to);
            period_months.push(evidence.summarize(&date, last, Some(date[..7].to_owned())));
            date = shift_day(last, 1);
        }
        // 연구개발 선택근무의 검토 월은 최초 합의일에 맞춘다. 단축 기간에도 기산일은 그대로다.
        if a.kind == "SELECTIVE_RND" && needs_rest(a) {
            let mut cursor = a.from.clone();
            let mut n = 1;
            while cursor.as_str() <= to {
                let end = work_regime_month_end(&a.from, n);
                let first = cursor.as_str().max(from);
                let last = end.as_str().min(to);
                if first <= last {
                    monthly_reviews.push(evidence.summarize(first, last, None));
                }
                cursor = shift_day(&end, 1);
                n += 1;
            }
        }
        evidence.check_days(a, from, to, &mut issues);
    } else {
        issues.push(issue(
            "EFFECTIVE_PERIOD",
            "실제 근무제 적용 기간을 확인하세요.",
            None,
            "BLOCKING",
        ));
    }
    let Slice {
        complete, totals, ..
    } = evidence.summarize(from, to, None);
    if valid && selective && totals.actual_minutes * 7 > 52 * 60 * span {
        issues.push(issue(
            "PERIOD_EXTENSION_REVIEW",
            "정산기간 평균 주 52시간을 초과한 실근로의 근거를 검토하세요.",
            None,
            "REVIEW",
        ));
    }
    let status = if evidence.as_of <= to {
        "PROVISIONAL"
    } else if complete && issues.iter().all(|i| i.severity == "NOTICE") {
        "READY_FOR_REVIEW"
    } else {
        "REVIEW_REQUIRED"
    };
    let codes = |severity: &str| {
        let mut seen = BTreeSet::new();
        issues
            .iter()
            .filter(|i| i.severity == severity && seen.insert(&i.code))
            .map(|i| i.code.clone())
            .collect()
    };
    Settlement {
        kind: a.kind.clone(),
        status: status.to_owned(),
        effective_from: from.to_owned(),
        effective_to: to.to_owned(),
        agreed_total_minutes: a.agreed_total_minutes,
        agreed_work_excess_minutes: a
            .agreed_total_minutes
            .filter(|&m| !short && m != 0)
            .map(|m| (totals.actual_minutes - m).max(0)),
        short_employment: short,
        period_months,
        monthly_reviews,
        reviewable_issue_codes: codes("REVIEW"),
        blocking_issue_codes: codes("BLOCKING"),
        issues,
        totals,
    }
}

pub fn can_review_work_regime_facts(settlement: &Settlement) -> bool {
    settlement.status == "REVIEW_REQUIRED"
        && settlement.blocking_issue_codes.is_empty()
        && !settlement.reviewable_issue_codes.is_empty()
}

pub fn can_resolve_work_regime_facts(settlement: &Settlement, resolution: &Resolution) -> bool {
    if !can_review_work_regime_facts(settlement)
        || !(1..=30).contains(&resolution.accepted_issue_codes.len())
        || [&resolution.action_memo, &resolution.payroll_review_memo]
            .iter()
            .any(|s| !(1..=2000).contains(&js_trim(s).chars().count()))
    {
        return false;
    }
    let mut accepted = BTreeSet::new();
    for item in &resolution.accepted_issue_codes {
        let code = js_trim(item);
        if !(1..=80).contains(&code.chars().count()) || !accepted.insert(code) {
            return false;
        }
    }
    accepted.len() == settlement.reviewable_issue_codes.len()
        && settlement
            .reviewable_issue_codes
            .iter()
            .all(|code| accepted.contains(code.as_str()))
}

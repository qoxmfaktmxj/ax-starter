use super::dto::PayrollRegimeBasis;
use ax_rules::day_work::{WorkDay, totals};

// TS Map과 같이 첫 등장 순서로 배정별 구간을 모은 다음 근무시간을 분 단위로 환산한다.
pub(super) fn payroll_regime_basis(days: &[WorkDay]) -> Vec<PayrollRegimeBasis> {
    let mut result = Vec::<PayrollRegimeBasis>::new();
    for day in days {
        let Some(regime) = &day.regime else { continue };
        if result
            .iter()
            .any(|r| r.regime.assignment_id == regime.assignment_id)
        {
            continue;
        }
        let group = days
            .iter()
            .filter(|d| {
                d.regime
                    .as_ref()
                    .is_some_and(|r| r.assignment_id == regime.assignment_id)
            })
            .cloned()
            .collect::<Vec<_>>();
        let summary = totals(&group);
        result.push(PayrollRegimeBasis {
            regime: regime.clone(),
            from: day.date.clone(),
            to: group.last().unwrap_or(day).date.clone(),
            planned_minutes: summary.planned,
            worked_minutes: summary.worked,
            approved_leave_minutes: summary.leave_minutes.unwrap_or(0),
        });
    }
    result
}

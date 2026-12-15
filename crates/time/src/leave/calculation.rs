//! 휴가 구간 계산. TS `packages/server/leave/calculation.ts`. 구간 값은 근무일 0시부터의 분이고 익일 시각은
//! 1440 이상이다.

use ax_rules::day_work::{LeaveSegment, Plan, iso_weekday, plan_clock};

/// TS `leaveSegments`: 근무 예정일이면 근무 시간에서 휴게를 뺀 구간과 `start`..`end`의 겹침이다.
pub fn leave_segments(
    plan: Option<&Plan>,
    date: &str,
    start: &str,
    end: &str,
    start_day_offset: u8,
    end_day_offset: u8,
) -> Vec<LeaveSegment> {
    let Some(plan) = plan.filter(|plan| {
        !plan.days_off.iter().any(|off| off == date) && plan.weekdays.contains(&iso_weekday(date))
    }) else {
        return Vec::new();
    };
    let from = plan_clock(&plan.start, None);
    let to = plan_clock(&plan.end, plan.end_day_offset);
    let blocks = match (&plan.break_start, &plan.break_end) {
        (Some(break_start), Some(break_end))
            if !break_start.is_empty() && !break_end.is_empty() =>
        {
            vec![
                (from, plan_clock(break_start, plan.break_start_day_offset)),
                (plan_clock(break_end, plan.break_end_day_offset), to),
            ]
        }
        _ => vec![(from, to)],
    };
    let (leave_start, leave_end) = (
        plan_clock(start, Some(start_day_offset)),
        plan_clock(end, Some(end_day_offset)),
    );
    blocks
        .into_iter()
        .map(|(block_start, block_end)| LeaveSegment {
            start: block_start.max(leave_start),
            end: block_end.min(leave_end),
        })
        .filter(|block| block.start < block.end)
        .collect()
}

/// TS `segmentMinutes`.
pub fn segment_minutes(segments: &[LeaveSegment]) -> i64 {
    segments
        .iter()
        .map(|segment| segment.end - segment.start)
        .sum()
}

/// TS `overlap`: 두 구간 목록에 겹치는 구간이 있는지.
pub fn overlap(left: &[LeaveSegment], right: &[LeaveSegment]) -> bool {
    left.iter()
        .any(|a| right.iter().any(|b| a.start < b.end && b.start < a.end))
}

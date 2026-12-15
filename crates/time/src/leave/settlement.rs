//! 근무 판정의 휴가 반영. TS `packages/server/leave/settlement.ts`.

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use ax_rules::day_work::{DayStatus, LeaveSegment, WorkDay};
use sqlx::types::Json;
use uuid::Uuid;

use super::calculation::{leave_segments, segment_minutes};

/// 정산 기간의 신청 또는 승인된 휴가 한 건(TS `getSettlementLeaves` 원소).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettlementLeave {
    pub date: String,
    pub status: String,
    pub segments: Vec<LeaveSegment>,
}

/// TS `getSettlementLeaves`: 사원과 부서의 `from`..=`to` 신청/승인 휴가. 순서는 TS처럼 정하지 않는다.
pub async fn get_settlement_leaves(
    tx: &mut Tx,
    employee_id: Uuid,
    org_id: Uuid,
    from: &str,
    to: &str,
) -> Result<Vec<SettlementLeave>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT leave_date::text AS "date!", status::text AS "status!",
                  segments AS "segments: Json<Vec<LeaveSegment>>"
           FROM leave_requests
           WHERE employee_id = $1 AND org_id = $2
             AND leave_date >= $3::text::date AND leave_date <= $4::text::date
             AND status IN ('APPROVED', 'PENDING')"#,
        employee_id,
        org_id,
        from,
        to
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(rows
        .into_iter()
        .map(|row| SettlementLeave {
            date: row.date,
            status: row.status,
            segments: row.segments.0,
        })
        .collect())
}

/// TS `reflectApprovedLeave`: 예정 근무 구간과 겹치는 승인 휴가만 인정한다. 예정 시간 전체가 휴가이고 아직
/// 근무 기록이 없으면(누락 또는 예정) 휴가 상태다.
pub fn reflect_approved_leave(day: &mut WorkDay, approved: &[LeaveSegment]) {
    day.approved_absence_segments = Some(Vec::new());
    if day.planned == 0 || approved.is_empty() {
        return;
    }
    let planned = leave_segments(day.plan.as_ref(), &day.date, "00:00", "23:59", 0, 1);
    let mut segments: Vec<LeaveSegment> = planned
        .iter()
        .flat_map(|work| {
            approved.iter().map(|leave| LeaveSegment {
                start: work.start.max(leave.start),
                end: work.end.min(leave.end),
            })
        })
        .filter(|segment| segment.start < segment.end)
        .collect();
    let minutes = segment_minutes(&segments);
    if minutes == 0 {
        return;
    }
    segments.sort_by_key(|segment| (segment.start, segment.end));
    day.approved_absence_segments = Some(segments);
    day.leave_minutes = Some(minutes);
    if minutes == day.planned && matches!(day.status, DayStatus::Missing | DayStatus::Planned) {
        day.status = DayStatus::Leave;
    }
}

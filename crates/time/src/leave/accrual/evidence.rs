//! 월마감 원본과 HR이 제출한 출근 증빙을 평가월별로 대조한다.

use std::collections::{BTreeMap, BTreeSet};

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use ax_rules::{
    day_work::shift_day,
    leave_accrual::{Month, Window},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::types::Json;
use utoipa::ToSchema;
use uuid::Uuid;

use super::dto::Attendance;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecordedMonth {
    pub month: Month,
    unknown_dates: i32,
    closure_versions: Vec<String>,
}

pub(super) async fn attendance_evidence(
    tx: &mut Tx,
    employee: Uuid,
    window: Option<&Window>,
) -> Result<Vec<RecordedMonth>, ApiProblem> {
    let Some(w) = window else { return Ok(vec![]) };
    let rows = sqlx::query!(
        r#"SELECT version, days AS "days: Json<Vec<Value>>" FROM day_work_closures
           WHERE employee_id=$1 AND month BETWEEN $2 AND $3 ORDER BY month,org_id"#,
        employee,
        &w.period_start[..7],
        &w.period_end[..7]
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut days = BTreeMap::<&str, Vec<(&Value, &str)>>::new();
    for row in &rows {
        for day in &row.days.0 {
            if let Some(date) = day["date"].as_str() {
                days.entry(date).or_default().push((day, &row.version));
            }
        }
    }
    let mut recorded = Vec::new();
    for period in &w.assessment_months {
        let mut unknown_dates = 0;
        let mut scheduled_days = 0;
        let mut attended_days = 0;
        let mut versions = BTreeSet::new();
        let mut date = period.period_start.clone();
        while date <= period.period_end {
            let entries = days
                .get(date.as_str())
                .map(Vec::as_slice)
                .unwrap_or_default();
            versions.extend(entries.iter().map(|(_, v)| *v));
            // 같은 날에 두 조직의 마감이 겹쳐도 버전은 모두 남기고 일수는 미확정으로 센다.
            match entries {
                [(day, _)] if day["status"] != "unassigned" => {
                    if day["scheduled"] == true {
                        scheduled_days += 1;
                        if day["status"] == "complete"
                            && day["workedMs"].as_f64().is_some_and(|v| v > 0.)
                        {
                            attended_days += 1;
                        }
                    }
                }
                _ => unknown_dates += 1,
            }
            date = shift_day(&date, 1);
        }
        recorded.push(RecordedMonth {
            month: Month {
                period_start: period.period_start.clone(),
                period_end: period.period_end.clone(),
                scheduled_days,
                attended_days,
                deemed_days: 0,
                confirmed_absent_days: 0,
                unconfirmed_days: scheduled_days - attended_days,
                deemed_evidence: None,
            },
            unknown_dates,
            closure_versions: versions.into_iter().map(str::to_owned).collect(),
        });
    }
    Ok(recorded)
}

#[derive(Debug, Serialize, Deserialize, ToSchema, PartialEq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[schema(as = LeaveAccrualSource)]
pub(super) enum Source {
    MonthClosure,
    Hr,
    Unconfirmed,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualAttendanceSource)]
pub(super) struct AttendanceSource {
    #[schema(format = Date)]
    period_start: String,
    #[schema(format = Date)]
    period_end: String,
    pub source: Source,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    closure_versions: Option<Vec<String>>,
}

pub(super) fn reconcile_attendance(
    recorded: &[RecordedMonth],
    manual: Option<&Attendance>,
) -> Result<(Vec<Month>, Vec<AttendanceSource>), ApiProblem> {
    let mut by_date = BTreeMap::new();
    for month in manual.into_iter().flat_map(|a| &a.months) {
        if by_date.insert(&month.period_start, month).is_some() {
            return Err(ApiProblem::invalid(
                "같은 평가 월의 출근 증빙이 중복되었습니다.",
            ));
        }
    }
    let mut months = Vec::new();
    let mut sources = Vec::new();
    for item in recorded {
        let m = &item.month;
        let supplied = by_date.remove(&m.period_start);
        let needs_hr = item.unknown_dates > 0 || m.unconfirmed_days > 0 || m.scheduled_days == 0;
        if supplied.is_some_and(|s| {
            s.period_end != m.period_end
                || s.scheduled_days < m.scheduled_days
                || s.scheduled_days > m.scheduled_days + item.unknown_dates
                || s.attended_days < m.attended_days
                || (!needs_hr
                    && (s.attended_days != m.attended_days
                        || s.deemed_days != 0
                        || s.confirmed_absent_days != 0
                        || s.unconfirmed_days != 0))
        }) {
            return Err(ApiProblem::invalid(
                "마감된 근태와 HR 출근 증빙의 기간 또는 일수가 일치하지 않습니다.",
            ));
        }
        let (source, month) = match (needs_hr, supplied) {
            (true, Some(s)) => (Source::Hr, s),
            (true, None) => (Source::Unconfirmed, m),
            (false, _) => (Source::MonthClosure, m),
        };
        months.push(month.clone());
        sources.push(AttendanceSource {
            period_start: m.period_start.clone(),
            period_end: m.period_end.clone(),
            source,
            closure_versions: Some(item.closure_versions.clone()),
        });
    }
    if !by_date.is_empty() {
        return Err(ApiProblem::invalid(
            "평가 기간에 해당하는 월의 증빙을 입력하세요.",
        ));
    }
    Ok((months, sources))
}

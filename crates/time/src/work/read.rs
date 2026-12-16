//! TS `attendance/work.ts`의 일별 근무 조회와 마감 직전 재집계.

use std::collections::BTreeMap;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    time::db_today,
};
use ax_rules::{
    attendance::{
        AttendanceState, PunchKind, business_date, day_bounds, format_instant, from_unix_ms,
        state_after, unix_ms,
    },
    day_work::{
        DayStatus, Plan, PriorShift, WorkCalendarMark, WorkDay, WorkEvent, WorkRegimeDay,
        WorkTotals, apply_calendar_days, assign_shift_dates, compare_day, is_overnight, month_end,
        shift_day, totals, week_start,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{Person, dto::ExtraPunch, parse_work_date, subject};
use crate::{
    leave::settlement::{get_settlement_leaves, reflect_approved_leave},
    regime::plans::list_regime_plans,
    schedule::{effective_work_plan, load_work_calendar},
};

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkSheet {
    employee_no: String,
    name: String,
    #[schema(format = Date)]
    date: String,
    #[schema(format = Date)]
    today: String,
    #[schema(value_type = Vec<WorkDay>)]
    week: Vec<Value>,
    weekly: WorkTotals,
    #[schema(value_type = Vec<WorkDay>)]
    pub(super) month: Value,
    monthly: WorkTotals,
    #[schema(value_type = Vec<Plan>)]
    plans: Vec<Value>,
    corrections: Vec<Correction>,
    #[schema(format = DateTime, required = true)]
    pub(super) closed_at: Option<String>,
    pub(super) version: String,
    pub(super) can_close: bool,
    #[serde(rename = "self")]
    is_self: bool,
}

#[derive(Debug, Serialize, ToSchema)]
struct Correction {
    id: Uuid,
    #[schema(format = Date)]
    day: String,
    reason: String,
    #[schema(value_type = Vec<ExtraPunch>)]
    entries: Value,
    status: String,
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    employee_no: Option<&str>,
    date: Option<&str>,
) -> Result<WorkSheet, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let (target, _, is_self) = subject(&mut tx, session, employee_no, false).await?;
    let (now, today) = db_today(&mut tx).await?;
    let date = parse_work_date(date.unwrap_or(&today))?;
    let result = sheet(&mut tx, &target, &date, now, is_self).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(result)
}

struct StoredPlan {
    start_date: String,
    end_date: String,
    plan: Value,
}

struct Schedule<'a> {
    plan: Option<Plan>,
    stored: Option<&'a Value>,
    regime: Option<WorkRegimeDay>,
    mark: Option<WorkCalendarMark>,
}

async fn schedules<'a>(
    tx: &mut Tx,
    target: &Person,
    plans: &'a [StoredPlan],
    lead: &str,
    to: &str,
) -> Result<BTreeMap<String, Schedule<'a>>, ApiProblem> {
    let mut calendar: BTreeMap<_, _> = load_work_calendar(tx, target.org_id, lead, to)
        .await?
        .into_iter()
        .map(|row| {
            (
                row.date,
                WorkCalendarMark {
                    kind: row.kind,
                    name: row.name,
                },
            )
        })
        .collect();
    let mut regimes = list_regime_plans(tx, target.id, target.org_id, lead, to).await?;
    let mut result = BTreeMap::new();
    let mut date = lead.to_owned();
    while date.as_str() <= to {
        let employed =
            date >= target.hire_date && target.retired_on.as_ref().is_none_or(|end| &date <= end);
        let schedule = if let Some(assignment) = regimes.remove(&date).filter(|_| employed) {
            Schedule {
                plan: assignment.plan,
                stored: None,
                regime: Some(WorkRegimeDay {
                    assignment_id: assignment.assignment_id,
                    kind: assignment.kind,
                    standard_day_minutes: assignment.standard_day_minutes,
                }),
                mark: None,
            }
        } else {
            let stored = plans
                .iter()
                .find(|row| employed && row.start_date <= date && date <= row.end_date)
                .map(|row| &row.plan);
            let plan = stored
                .map(Plan::deserialize)
                .transpose()
                .map_err(|_| ApiProblem::internal())?;
            let mark = calendar.remove(&date);
            Schedule {
                plan: effective_work_plan(plan, &date, mark.as_ref()),
                stored,
                regime: None,
                mark,
            }
        };
        result.insert(date.clone(), schedule);
        date = shift_day(&date, 1);
    }
    Ok(result)
}

// 계획은 DB의 jsonb 순서로 내려온다. TS는 조직 달력 적용 시에도 두 필드의 위치를 유지한다.
// 근로시간제에서 만든 계획에는 이 처리를 하지 않는다.
fn snapshot(day: &WorkDay, stored: Option<&Value>) -> Result<Value, ApiProblem> {
    let mut value = serde_json::to_value(day).map_err(|_| ApiProblem::internal())?;
    if let Some(original) = stored {
        let mut plan = original.clone();
        plan["weekdays"] = value["plan"]["weekdays"].take();
        plan["daysOff"] = value["plan"]["daysOff"].take();
        value["plan"] = plan;
    }
    Ok(value)
}

fn visible_plans(plans: Vec<StoredPlan>, retired_on: Option<&str>) -> Vec<Value> {
    plans
        .into_iter()
        .filter_map(|mut row| {
            if let Some(end) = retired_on {
                if row.start_date.as_str() > end {
                    return None;
                }
                if row.end_date.as_str() > end {
                    row.plan["to"] = json!(end);
                    if let Some(days) = row.plan["daysOff"].as_array_mut() {
                        days.retain(|day| day.as_str().is_some_and(|date| date <= end));
                    }
                }
            }
            Some(row.plan)
        })
        .collect()
}

struct Punch {
    org_id: Uuid,
    kind: String,
    at: OffsetDateTime,
    correction_id: Option<Uuid>,
}

fn hide_other_org(day: &mut WorkDay, rows: &[Punch], org_id: Uuid) {
    if rows.iter().all(|row| row.org_id == org_id) {
        return;
    }
    day.events = std::mem::take(&mut day.events)
        .into_iter()
        .zip(rows)
        .filter_map(|(event, row)| (row.org_id == org_id).then_some(event))
        .collect();
    day.first = day
        .events
        .iter()
        .find(|event| event.kind == PunchKind::In)
        .map(|e| e.at.clone());
    day.last = day
        .events
        .iter()
        .rev()
        .find(|event| event.kind == PunchKind::Out)
        .map(|e| e.at.clone());
    day.status = if !day.events.is_empty() || day.worked_ms != 0 || day.scheduled {
        DayStatus::Review
    } else if day.plan.is_some() || day.regime.is_some() {
        DayStatus::Rest
    } else {
        DayStatus::Unassigned
    };
}

pub(super) async fn sheet(
    tx: &mut Tx,
    target: &Person,
    date: &str,
    now: OffsetDateTime,
    is_self: bool,
) -> Result<WorkSheet, ApiProblem> {
    let month = date.get(..7).ok_or_else(ApiProblem::internal)?;
    let month_first = format!("{month}-01");
    let month_last = month_end(date);
    let month_lead = shift_day(&month_first, -1);
    let week_first = week_start(date);
    let week_last = shift_day(&week_first, 6);
    // 첫날로 넘어온 전날 교대와 마지막 날의 익일 타각을 모두 읽는다.
    let lead = shift_day(week_first.as_str().min(&month_first), -1);
    let to = week_last.as_str().max(&month_last);
    let (start, _) = day_bounds(&lead).ok_or_else(ApiProblem::internal)?;
    let (_, end) = day_bounds(&shift_day(to, 1)).ok_or_else(ApiProblem::internal)?;
    let start = from_unix_ms(start);

    let plans = sqlx::query_as!(
        StoredPlan,
        r#"SELECT start_date::text AS "start_date!", end_date::text AS "end_date!", plan
           FROM day_work_plans WHERE employee_id = $1 AND org_id = $2
             AND start_date <= $3::text::date AND end_date >= $4::text::date
           ORDER BY start_date"#,
        target.id,
        target.org_id,
        to,
        lead
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let schedules = schedules(tx, target, &plans, &lead, to).await?;
    let closures = sqlx::query!(
        r#"SELECT month, days AS "days: Json<Vec<Value>>", version, closed_at FROM day_work_closures
           WHERE employee_id = $1 AND org_id = $2 AND month >= $3 AND month <= $4"#,
        target.id,
        target.org_id,
        &lead[..7],
        &to[..7]
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let fixed: BTreeMap<_, _> = closures
        .iter()
        .flat_map(|closure| &closure.days.0)
        .filter_map(|day| day["date"].as_str().map(|date| (date, day)))
        .collect();
    let mut corrections = sqlx::query_as!(
        Correction,
        r#"SELECT id, day::text AS "day!", reason, entries, status FROM punch_corrections
           WHERE employee_id = $1 AND org_id = $2
             AND day >= $3::text::date AND day <= $4::text::date
           ORDER BY requested_at DESC"#,
        target.id,
        target.org_id,
        month_lead,
        month_last
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let before = sqlx::query!(
        "SELECT org_id, kind, at FROM attendance_punches WHERE employee_id = $1 AND at < $2
         ORDER BY at DESC, seq DESC LIMIT 1",
        target.id,
        start
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let history = sqlx::query_as!(
        Punch,
        "SELECT org_id, kind, at, correction_id FROM attendance_punches
         WHERE employee_id = $1 AND at >= $2 AND at < $3 AND at <= $4
         ORDER BY at, seq",
        target.id,
        start,
        from_unix_ms(end),
        now
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let leaves = get_settlement_leaves(tx, target.id, target.org_id, &lead, to).await?;

    let mut prior = PriorShift {
        kind: before
            .as_ref()
            .filter(|row| row.org_id == target.org_id)
            .map(|row| PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal))
            .transpose()?,
        date: before.as_ref().map(|row| business_date(unix_ms(row.at))),
    };
    let overnight = |date: &str| is_overnight(schedules.get(date).and_then(|s| s.plan.as_ref()));
    // 전 소속 타각은 교대 경계에만 반영하고, 응답에서는 해당 이벤트와 처음/마지막 시각을 지운다.
    let timeline = history
        .iter()
        .map(|row| {
            let kind = if row.org_id == target.org_id {
                PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal)?
            } else {
                PunchKind::Out
            };
            Ok((format_instant(unix_ms(row.at)), kind))
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    let owners = assign_shift_dates(&timeline, &prior, overnight);
    let mut days = Vec::with_capacity(schedules.len());
    let mut archived = Vec::with_capacity(schedules.len());
    let mut cursor = 0;
    for (day, schedule) in &schedules {
        let first = cursor;
        while owners.get(cursor) == Some(day) {
            cursor += 1;
        }
        let rows = &history[first..cursor];
        let events = timeline[first..cursor]
            .iter()
            .zip(rows)
            .map(|((at, kind), row)| WorkEvent {
                at: at.clone(),
                kind: *kind,
                corrected: row.correction_id.is_some(),
            })
            .collect();
        let carried = if state_after(prior.kind) != AttendanceState::Off
            && prior
                .date
                .as_deref()
                .is_some_and(|previous| previous == shift_day(day, -1) && overnight(previous))
        {
            None
        } else {
            prior.kind
        };
        let mut result = compare_day(
            day,
            schedule.plan.clone(),
            events,
            carried,
            unix_ms(now),
            schedule.regime.clone(),
        );
        result.calendar = schedule.mark.clone();
        if let Some(last) = result.events.last() {
            prior.kind = Some(last.kind);
            prior.date = Some(day.clone());
        }
        hide_other_org(&mut result, rows, target.org_id);
        if let Some(kept) = fixed.get(day.as_str()) {
            result = WorkDay::deserialize(*kept).map_err(|_| ApiProblem::internal())?;
            archived.push(true);
        } else {
            let approved: Vec<_> = leaves
                .iter()
                .filter(|leave| leave.date == *day && leave.status == "APPROVED")
                .flat_map(|leave| &leave.segments)
                .copied()
                .collect();
            reflect_approved_leave(&mut result, &approved);
            archived.push(false);
        }
        days.push(result);
    }
    apply_calendar_days(&mut days, |index| archived[index]);

    let month_days = &days[days.partition_point(|day| day.date < month_first)
        ..days.partition_point(|day| day.date <= month_last)];
    let week_days = &days[days.partition_point(|day| day.date < week_first)
        ..days.partition_point(|day| day.date <= week_last)];
    let encode = |day: &WorkDay| {
        if let Some(kept) = fixed.get(day.date.as_str()) {
            return Ok((*kept).clone());
        }
        snapshot(day, schedules.get(&day.date).and_then(|s| s.stored))
    };
    let month_rows = Value::Array(month_days.iter().map(encode).collect::<Result<_, _>>()?);
    let week = week_days.iter().map(encode).collect::<Result<_, _>>()?;
    let weekly = totals(week_days);
    let monthly = totals(month_days);
    let closed = closures.iter().find(|row| row.month == month);
    let version = closed.map_or_else(|| command::digest(&month_rows), |row| row.version.clone());
    let spill_open = days.iter().any(|day| {
        day.date == month_lead
            && is_overnight(day.plan.as_ref())
            && (day.status == DayStatus::Open
                || corrections
                    .iter()
                    .any(|c| c.day == month_lead && c.status == "pending"))
    });
    corrections.retain(|c| c.day >= month_first);
    let today = business_date(unix_ms(now));
    let can_close = closed.is_none()
        && !corrections
            .iter()
            .any(|c| c.status == "pending" && c.day.starts_with(month))
        && !spill_open
        && !leaves
            .iter()
            .any(|leave| leave.status == "PENDING" && leave.date.starts_with(month))
        && monthly.issues == 0
        && month_days
            .iter()
            .any(|day| day.scheduled || day.regime.is_some())
        && month_last < today;
    Ok(WorkSheet {
        employee_no: target.employee_no.clone(),
        name: target.name.clone(),
        date: date.to_owned(),
        today,
        week,
        weekly,
        month: month_rows,
        monthly,
        plans: visible_plans(plans, target.retired_on.as_deref()),
        corrections,
        closed_at: closed.map(|row| format_instant(unix_ms(row.closed_at))),
        version,
        can_close,
        is_self,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn snapshot_keeps_jsonb_key_order_after_calendar_adjustment() {
        let date = "2025-09-01";
        let stored = json!({
            "to":date,"end":"18:00","from":date,"start":"09:00","daysOff":[],
            "breakEnd":"13:00","weekdays":[1],"breakStart":"12:00"
        });
        let mark = WorkCalendarMark {
            kind: "HOLIDAY".into(),
            name: "임시 휴무".into(),
        };
        let plan =
            effective_work_plan(Some(Plan::deserialize(&stored).unwrap()), date, Some(&mark));
        let day = compare_day(date, plan, Vec::new(), None, 0, None);
        let raw = snapshot(&day, Some(&stored)).unwrap();
        let mut expected = stored;
        expected["daysOff"] = json!([date]);
        assert_eq!(
            command::stringify(&raw["plan"]),
            command::stringify(&expected)
        );
        assert_eq!(
            command::stringify(&snapshot(&day, None).unwrap()),
            serde_json::to_string(&day).unwrap()
        );
    }

    #[test]
    fn former_org_punch_ends_interval_without_exposing_time() {
        let org_id = Uuid::from_u128(1);
        let current = Punch {
            org_id,
            kind: "IN".into(),
            at: OffsetDateTime::UNIX_EPOCH,
            correction_id: None,
        };
        let previous = Punch {
            org_id: Uuid::from_u128(2),
            kind: "OUT".into(),
            at: from_unix_ms(60_000),
            correction_id: None,
        };
        let events = vec![
            WorkEvent {
                at: format_instant(0),
                kind: PunchKind::In,
                corrected: false,
            },
            WorkEvent {
                at: format_instant(60_000),
                kind: PunchKind::Out,
                corrected: false,
            },
        ];
        let mut day = compare_day("1970-01-01", None, events, None, 120_000, None);
        hide_other_org(&mut day, &[current, previous], org_id);
        assert_eq!(day.events.len(), 1);
        assert_eq!(day.first, Some(format_instant(0)));
        assert!(day.last.is_none());
        assert_eq!(day.worked_ms, 60_000);
        assert_eq!(day.status, DayStatus::Review);
    }

    #[test]
    fn retirement_trims_visible_plans_and_their_days_off() {
        let stored = |start: &str| StoredPlan {
            start_date: start.into(),
            end_date: "2025-10-01".into(),
            plan: json!({"from":start,"to":"2025-10-01","daysOff":["2025-09-15","2025-09-16"]}),
        };
        let plans = visible_plans(
            vec![stored("2025-09-01"), stored("2025-09-16")],
            Some("2025-09-15"),
        );
        assert_eq!(
            plans,
            [json!({"from":"2025-09-01","to":"2025-09-15","daysOff":["2025-09-15"]})]
        );
    }
}

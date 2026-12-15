//! 조직 근무 달력과 하루 근무표. TS `packages/server/attendance/schedule.ts`.

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    lock,
};
use ax_rules::day_work::{Plan, WorkCalendarMark, WorkRegimeDay, iso_weekday};
use serde::Serialize;
use sqlx::types::Json;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::regime::plans::list_regime_plans;

/// TS `lockWorkCalendar`: `pg_advisory_xact_lock(hashtextextended('work-calendar:' || <orgId>, 0))`. TS처럼
/// 호출 측이 받은 문자열을 그대로 키로 쓴다(요청 원문이 대문자면 다른 키다).
pub async fn lock_work_calendar(tx: &mut Tx, org_id: &str) -> Result<(), ApiProblem> {
    lock::xact_text(tx, &format!("work-calendar:{org_id}")).await
}

/// TS `effectiveWorkPlan`: 달력 휴일은 근무표 휴무일에 더하고, 달력 근무일은 그 요일을 근무 요일에 더한다.
/// 근무표가 이미 그날을 휴무일로 두었으면 근무표를 따른다.
pub fn effective_work_plan(
    plan: Option<Plan>,
    date: &str,
    mark: Option<&WorkCalendarMark>,
) -> Option<Plan> {
    let mut plan = plan?;
    let Some(mark) = mark else {
        return Some(plan);
    };
    if plan.days_off.iter().any(|off| off == date) {
        return Some(plan);
    }
    if mark.kind == "HOLIDAY" {
        plan.days_off.push(date.to_owned());
        return Some(plan);
    }
    let weekday = iso_weekday(date);
    if !plan.weekdays.contains(&weekday) {
        plan.weekdays.push(weekday);
        plan.weekdays.sort_unstable();
    }
    Some(plan)
}

// `WorkCalendarDay`(contracts/day-work.ts). 키 순서는 TS select 순서다.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct WorkCalendarDay {
    pub id: Uuid,
    #[schema(format = Date)]
    pub date: String,
    pub kind: String,
    pub name: String,
    pub row_version: i32,
}

/// TS `loadWorkCalendar`: 조직의 `from`..=`to` 달력 항목(날짜순).
pub async fn load_work_calendar(
    tx: &mut Tx,
    org_id: Uuid,
    from: &str,
    to: &str,
) -> Result<Vec<WorkCalendarDay>, ApiProblem> {
    sqlx::query_as!(
        WorkCalendarDay,
        r#"SELECT id, date::text AS "date!", kind, name, row_version FROM work_calendar_days
           WHERE org_id = $1 AND date >= $2::text::date AND date <= $3::text::date
           ORDER BY date"#,
        org_id,
        from,
        to
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

/// 하루 근무표와 근로시간제 배정(TS `readEffectiveWorkSchedule` 결과).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveSchedule {
    pub plan: Option<Plan>,
    pub regime: Option<WorkRegimeDay>,
}

/// TS `readEffectiveWorkSchedule`: 근로시간제 배정이 있으면 그 근무표, 없으면 그날을 포함하는 가장 이른 근무표에
/// 조직 달력을 반영한 것이다.
pub async fn read_effective_work_schedule(
    tx: &mut Tx,
    employee_id: Uuid,
    org_id: Uuid,
    date: &str,
) -> Result<EffectiveSchedule, ApiProblem> {
    if let Some(regime) = list_regime_plans(tx, employee_id, org_id, date, date)
        .await?
        .remove(date)
    {
        return Ok(EffectiveSchedule {
            plan: regime.plan,
            regime: Some(WorkRegimeDay {
                assignment_id: regime.assignment_id,
                kind: regime.kind,
                standard_day_minutes: regime.standard_day_minutes,
            }),
        });
    }
    let row = sqlx::query_scalar!(
        r#"SELECT plan AS "plan: Json<Plan>" FROM day_work_plans
           WHERE employee_id = $1 AND org_id = $2
             AND start_date <= $3::text::date AND end_date >= $3::text::date
           ORDER BY start_date ASC LIMIT 1"#,
        employee_id,
        org_id,
        date
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let Some(Json(plan)) = row else {
        return Ok(EffectiveSchedule {
            plan: None,
            regime: None,
        });
    };
    let mark = load_work_calendar(tx, org_id, date, date)
        .await?
        .into_iter()
        .next()
        .map(|day| WorkCalendarMark {
            kind: day.kind,
            name: day.name,
        });
    Ok(EffectiveSchedule {
        plan: effective_work_plan(Some(plan), date, mark.as_ref()),
        regime: None,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use ax_rules::day_work::{Plan, WorkCalendarMark};
    use serde_json::json;

    use super::effective_work_plan;

    fn plan() -> Plan {
        serde_json::from_value(json!({
            "from": "2026-12-01", "to": "2026-12-31", "weekdays": [1, 3, 5], "daysOff": ["2026-12-04"],
            "start": "09:00", "end": "18:00", "breakStart": null, "breakEnd": null,
        }))
        .unwrap()
    }

    fn mark(kind: &str) -> WorkCalendarMark {
        WorkCalendarMark {
            kind: kind.to_owned(),
            name: "가상".to_owned(),
        }
    }

    #[test]
    fn calendar_marks_adjust_plan_days() {
        assert_eq!(
            effective_work_plan(None, "2026-12-07", Some(&mark("HOLIDAY"))),
            None
        );
        assert_eq!(
            effective_work_plan(Some(plan()), "2026-12-07", None),
            Some(plan())
        );
        let holiday =
            effective_work_plan(Some(plan()), "2026-12-07", Some(&mark("HOLIDAY"))).unwrap();
        assert_eq!(holiday.days_off, ["2026-12-04", "2026-12-07"]);
        // 2026-12-08은 화요일이다. 근무일 표시는 요일을 정렬해 더한다.
        let workday =
            effective_work_plan(Some(plan()), "2026-12-08", Some(&mark("WORKDAY"))).unwrap();
        assert_eq!(workday.weekdays, [1, 2, 3, 5]);
        let kept = effective_work_plan(Some(plan()), "2026-12-04", Some(&mark("WORKDAY"))).unwrap();
        assert_eq!(kept, plan());
        let same = effective_work_plan(Some(plan()), "2026-12-07", Some(&mark("WORKDAY"))).unwrap();
        assert_eq!(same, plan());
    }
}

//! 근로시간제 배정의 날짜별 근무표. TS `packages/server/attendance/regime-plans.ts`.

use std::collections::BTreeMap;

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use ax_rules::day_work::{Plan, iso_weekday, shift_day};
use serde::Deserialize;
use sqlx::types::Json;
use uuid::Uuid;

/// 배정 일정의 하루(TS `workRegimePlanDay`에서 근무표에 쓰는 필드).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegimePlanDay {
    pub date: String,
    pub start: String,
    pub end: String,
    #[serde(default)]
    pub break_start: Option<String>,
    #[serde(default)]
    pub break_end: Option<String>,
}

/// 저장한 배정(`work_regime_assignments.assignment`)에서 근무표에 쓰는 필드.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Assignment {
    kind: String,
    #[serde(default)]
    standard_day_minutes: Option<i64>,
    days: Vec<RegimePlanDay>,
}

/// TS `RegimePlan`. `assignment_id`는 DB 소문자 UUID 문자열이다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegimePlan {
    pub assignment_id: String,
    pub kind: String,
    pub plan: Option<Plan>,
    pub standard_day_minutes: Option<i64>,
}

/// TS `regimeDayPlan`: 일정이 있는 날은 그날 하루짜리 근무표, 없는 날은 근무표 없음이다.
pub fn regime_day_plan(date: &str, day: Option<&RegimePlanDay>) -> Option<Plan> {
    let day = day?;
    Some(Plan {
        from: date.to_owned(),
        to: date.to_owned(),
        weekdays: vec![iso_weekday(date)],
        days_off: Vec::new(),
        start: day.start.clone(),
        end: day.end.clone(),
        end_day_offset: None,
        break_start: day.break_start.clone(),
        break_start_day_offset: None,
        break_end: day.break_end.clone(),
        break_end_day_offset: None,
    })
}

/// TS `listRegimePlans`: 기간과 겹치는 배정의 날짜별 근무표. 배정 시작일순으로 덮어쓰므로 겹치면 늦게 시작한
/// 배정이 남는다. TS는 날짜 키 `Map`을 돌려주고 호출 측이 `.get(date)`로 읽으므로 날짜순 맵으로 돌려준다.
pub async fn list_regime_plans(
    tx: &mut Tx,
    employee_id: Uuid,
    org_id: Uuid,
    from: &str,
    to: &str,
) -> Result<BTreeMap<String, RegimePlan>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT id, starts_on::text AS "from!", ends_on::text AS "to!",
                  assignment AS "assignment: Json<Assignment>"
           FROM work_regime_assignments
           WHERE employee_id = $1 AND org_id = $2
             AND starts_on <= $4::text::date AND ends_on >= $3::text::date
           ORDER BY starts_on ASC"#,
        employee_id,
        org_id,
        from,
        to
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let mut planned = BTreeMap::new();
    for row in rows {
        let Json(assignment) = row.assignment;
        let start = if from < row.from.as_str() {
            row.from.clone()
        } else {
            from.to_owned()
        };
        let end = if to > row.to.as_str() {
            row.to
        } else {
            to.to_owned()
        };
        let days: BTreeMap<&str, &RegimePlanDay> = assignment
            .days
            .iter()
            .map(|day| (day.date.as_str(), day))
            .collect();
        let mut date = start;
        while date <= end {
            planned.insert(
                date.clone(),
                RegimePlan {
                    assignment_id: row.id.to_string(),
                    kind: assignment.kind.clone(),
                    plan: regime_day_plan(&date, days.get(date.as_str()).copied()),
                    standard_day_minutes: assignment.standard_day_minutes.filter(|m| *m != 0),
                },
            );
            date = shift_day(&date, 1);
        }
    }
    Ok(planned)
}

/// TS `hasRegimeSettlement`: 사원의 근로시간제 정산 기간이 `from`..=`to`와 겹치는지.
pub async fn has_regime_settlement(
    tx: &mut Tx,
    employee_id: Uuid,
    from: &str,
    to: &str,
) -> Result<bool, ApiProblem> {
    let row = sqlx::query_scalar!(
        "SELECT assignment_id FROM work_regime_settlements
         WHERE employee_id = $1 AND starts_on <= $3::text::date AND ends_on >= $2::text::date
         LIMIT 1",
        employee_id,
        from,
        to
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(row.is_some())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use serde_json::json;

    use super::{RegimePlanDay, regime_day_plan};

    #[test]
    fn day_plan_is_single_day_with_optional_break() {
        assert_eq!(regime_day_plan("2026-12-07", None), None);
        let day: RegimePlanDay = serde_json::from_value(
            json!({ "date": "2026-12-07", "start": "08:00", "end": "17:00" }),
        )
        .unwrap();
        let plan = regime_day_plan("2026-12-07", Some(&day)).unwrap();
        assert_eq!(
            serde_json::to_value(&plan).unwrap(),
            json!({
                "from": "2026-12-07", "to": "2026-12-07", "weekdays": [1], "daysOff": [],
                "start": "08:00", "end": "17:00", "breakStart": null, "breakEnd": null,
            })
        );
        let sunday = regime_day_plan("2026-12-06", Some(&day)).unwrap();
        assert_eq!(sunday.weekdays, [7]);
    }
}

//! 근로시간제 정산의 날짜별 근무와 휴가 근거. TS `attendance/regime-facts.ts`.

use std::collections::{BTreeMap, BTreeSet};

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use ax_rules::{
    attendance::{
        AttendanceState, PunchKind, business_date, day_bounds, format_instant, from_unix_ms,
        next_punches, parse_instant, state_after, unix_ms,
    },
    day_work::{DayStatus, Interval, compare_day, shift_day},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::types::Json;
use time::OffsetDateTime;
use uuid::Uuid;

use super::plans::{RegimePlanDay, regime_day_plan};
use crate::leave::settlement::{get_settlement_leaves, reflect_approved_leave};

struct Pulse {
    at: OffsetDateTime,
    kind: String,
    org_id: Uuid,
}

impl Pulse {
    fn own_kind(&self, org_id: Uuid) -> Option<PunchKind> {
        if self.org_id == org_id {
            PunchKind::parse(&self.kind)
        } else {
            None
        }
    }
}

// 휴게 중에는 실근무 구간만 닫힌다. 퇴근이 확인되기 전까지는 교대 전체가 미확정이다.
fn confirmed_intervals(
    mut prior: Option<PunchKind>,
    events: impl IntoIterator<Item = (i64, Option<PunchKind>)>,
    start: i64,
    end: i64,
) -> (Vec<Interval>, Vec<Interval>) {
    let mut intervals = Vec::new();
    let mut incomplete = Vec::new();
    let mut working = (state_after(prior) == AttendanceState::Working).then_some(start);
    let mut unresolved = (state_after(prior) != AttendanceState::Off).then_some(start);
    for (at, kind) in events {
        // 다른 조직의 타각과 잘못된 순서는 직전 구간을 끊고 해당 시각도 미확정으로 남긴다.
        let Some(kind) = kind.filter(|k| next_punches(state_after(prior)).contains(k)) else {
            incomplete.push(Interval {
                start: unresolved.unwrap_or(at),
                end: (at + 1).min(end),
            });
            prior = None;
            working = None;
            unresolved = None;
            continue;
        };
        prior = Some(kind);
        let state = state_after(prior);
        if let Some(from) = working {
            let until = at.min(end);
            if state != AttendanceState::Working && until > from {
                intervals.push(Interval {
                    start: from,
                    end: until,
                });
            }
        }
        working = (state == AttendanceState::Working).then_some(at);
        unresolved = (state != AttendanceState::Off).then_some(unresolved.unwrap_or(at));
    }
    if let Some(from) = unresolved.filter(|&from| from < end) {
        incomplete.push(Interval { start: from, end });
    }
    (intervals, incomplete)
}

// 하루 안의 밀리초만 분으로 바꾼다. 실제 구간의 초와 밀리초는 의무시간대 판정에 필요하다.
fn minutes(ms: i64) -> Value {
    if ms % 60_000 == 0 {
        json!(ms / 60_000)
    } else {
        json!(ms as f64 / 60_000.0)
    }
}

fn daily_segments(parts: &[Interval], start: i64, end: i64) -> Vec<Value> {
    parts
        .iter()
        .map(|part| {
            json!({
                "start": minutes(part.start.max(start) - start),
                "end": minutes(part.end.min(end) - start),
            })
        })
        .collect()
}

/// 마감 당시의 타각이 그날 안에서 시간순이고 저장한 합계와 맞아야 구간을 재현할 수 있다.
fn frozen_work_segments(day: &Value, start: i64, end: i64) -> Option<Vec<Value>> {
    let events = day["events"].as_array()?;
    let mut pulses = Vec::with_capacity(events.len());
    for event in events {
        let at = parse_instant(event["at"].as_str()?)?;
        if !(start..end).contains(&at) || pulses.last().is_some_and(|&(last, _)| at <= last) {
            return None;
        }
        pulses.push((at, PunchKind::parse(event["kind"].as_str()?)));
    }
    let (intervals, incomplete) = confirmed_intervals(None, pulses, start, end);
    let total: i64 = intervals.iter().map(|part| part.end - part.start).sum();
    if !incomplete.is_empty() || total != day["workedMs"].as_i64()? {
        return None;
    }
    Some(daily_segments(&intervals, start, end))
}

// 정산 버전은 마감 여부에 따라 서로 다른 TS 객체의 키 순서까지 포함한다.
fn frozen_fact(date: &str, day: &Value, start: i64, end: i64) -> Result<Value, ApiProblem> {
    let pending = matches!(day["status"].as_str(), Some("open" | "missing" | "review"));
    let leave = day["leaveMinutes"].as_i64().unwrap_or(0);
    let worked = day["workedMs"].as_i64().ok_or_else(ApiProblem::internal)?;
    let mut fact = json!({
        "date": date,
        "actualMinutes": worked.div_euclid(60_000),
        "paidAbsenceMinutes": 0,
        "approvedAbsenceMinutes": leave,
        "status": if pending { "PENDING" } else { "CONFIRMED" },
    });
    for key in ["first", "last"] {
        if let Some(at) = day[key].as_str().filter(|s| !s.is_empty()) {
            fact[key] = json!(at);
        }
    }
    if let Some(segments) = frozen_work_segments(day, start, end) {
        fact["workedSegments"] = Value::Array(segments);
    }
    // 과거 마감에 승인 휴가 시간만 있으면 구간을 추측하지 않는다. jsonb 원본의 키 순서도 보존한다.
    if let Some(approved) = day.get("approvedAbsenceSegments") {
        fact["approvedAbsenceSegments"] = approved.clone();
    } else if leave == 0 {
        fact["approvedAbsenceSegments"] = json!([]);
    }
    Ok(fact)
}

pub(super) async fn read_work_regime_facts(
    tx: &mut Tx,
    employee_id: Uuid,
    org_id: Uuid,
    assignment: &Value,
    from: &str,
    through: &str,
    now: OffsetDateTime,
) -> Result<Vec<Value>, ApiProblem> {
    let today = business_date(unix_ms(now));
    let through = through.min(&today);
    if through < from {
        return Ok(Vec::new());
    }
    let start = day_bounds(from).ok_or_else(ApiProblem::internal)?.0;
    let end = day_bounds(through).ok_or_else(ApiProblem::internal)?.1;
    let before = sqlx::query_as!(
        Pulse,
        "SELECT org_id, kind, at FROM attendance_punches WHERE employee_id = $1 AND at < $2
         ORDER BY at DESC, seq DESC LIMIT 1",
        employee_id,
        from_unix_ms(start)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let events = sqlx::query_as!(
        Pulse,
        "SELECT org_id, kind, at FROM attendance_punches
         WHERE employee_id = $1 AND at >= $2 AND at < $3 AND at <= $4 ORDER BY at, seq",
        employee_id,
        from_unix_ms(start),
        from_unix_ms(end),
        now
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 기간 직후 첫 타각까지 읽어 마지막 근무 구간이 종료됐는지 확인한다.
    let boundary = sqlx::query_as!(
        Pulse,
        "SELECT org_id, kind, at FROM attendance_punches
         WHERE employee_id = $1 AND at >= $2 AND at <= $3 ORDER BY at, seq LIMIT 1",
        employee_id,
        from_unix_ms(end),
        now
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let prior = before.and_then(|p| p.own_kind(org_id));
    let pulses = events
        .into_iter()
        .chain(boundary)
        .map(|p| (unix_ms(p.at), p.own_kind(org_id)));
    let (intervals, incomplete) = confirmed_intervals(prior, pulses, start, end);
    let monthly = sqlx::query!(
        r#"SELECT month, days AS "days: Json<Vec<Value>>" FROM day_work_closures
           WHERE employee_id = $1 AND org_id = $2 AND month >= $3 AND month <= $4"#,
        employee_id,
        org_id,
        &from[..7],
        &through[..7]
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let fixed: BTreeMap<_, _> = monthly
        .iter()
        .flat_map(|m| &m.days.0)
        .filter_map(|day| day["date"].as_str().map(|date| (date, day)))
        .collect();
    let closed: BTreeSet<_> = monthly.iter().map(|m| m.month.as_str()).collect();
    let pending: BTreeSet<_> = sqlx::query_scalar!(
        r#"SELECT day::text AS "date!" FROM punch_corrections
           WHERE employee_id = $1 AND org_id = $2 AND status = 'pending'
             AND day >= $3::text::date AND day <= $4::text::date"#,
        employee_id,
        org_id,
        from,
        through
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .collect();
    let leaves = get_settlement_leaves(tx, employee_id, org_id, from, through).await?;
    let days = Vec::<RegimePlanDay>::deserialize(&assignment["days"])
        .map_err(|_| ApiProblem::internal())?;
    let planned: BTreeMap<_, _> = days.iter().map(|d| (d.date.as_str(), d)).collect();
    let mut facts = Vec::new();
    let mut date = from.to_owned();
    while date.as_str() <= through {
        let (day_start, day_end) = day_bounds(&date).ok_or_else(ApiProblem::internal)?;
        if let Some(day) = fixed.get(date.as_str()) {
            facts.push(frozen_fact(&date, day, day_start, day_end)?);
        } else if closed.contains(&date[..7]) {
            facts.push(json!({
                "date": date, "actualMinutes": 0, "paidAbsenceMinutes": 0, "status": "PENDING"
            }));
        } else {
            let overlaps = |part: &Interval| part.start < day_end && part.end > day_start;
            let parts: Vec<_> = intervals.iter().copied().filter(overlaps).collect();
            let worked: i64 = parts
                .iter()
                .map(|p| p.end.min(day_end) - p.start.max(day_start))
                .sum();
            let mut date_leaves = leaves.iter().filter(|l| l.date == date);
            let approved: Vec<_> = date_leaves
                .clone()
                .filter(|l| l.status == "APPROVED")
                .flat_map(|l| l.segments.iter().copied())
                .collect();
            let mut expected = compare_day(
                &date,
                regime_day_plan(&date, planned.get(date.as_str()).copied()),
                Vec::new(),
                None,
                unix_ms(now),
                None,
            );
            reflect_approved_leave(&mut expected, &approved);
            let pending_evidence = pending.contains(&date)
                || date_leaves.any(|l| l.status == "PENDING")
                || incomplete.iter().any(overlaps)
                || parts.iter().any(|p| p.start < day_start || p.end > day_end)
                || (date == from && state_after(prior) != AttendanceState::Off)
                || (expected.scheduled && worked == 0 && expected.status != DayStatus::Leave);
            let mut fact = json!({
                "date": date,
                "actualMinutes": worked / 60_000,
                "paidAbsenceMinutes": 0,
                "approvedAbsenceMinutes": expected.leave_minutes.unwrap_or(0),
                "status": if pending_evidence { "PENDING" } else { "CONFIRMED" },
                "workedSegments": daily_segments(&parts, day_start, day_end),
                "approvedAbsenceSegments": expected.approved_absence_segments.unwrap_or_default(),
            });
            if let (Some(first), Some(last)) = (parts.first(), parts.last()) {
                fact["first"] = json!(format_instant(first.start.max(day_start)));
                fact["last"] = json!(format_instant(last.end.min(day_end)));
            }
            facts.push(fact);
        }
        date = shift_day(&date, 1);
    }
    Ok(facts)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use ax_kernel::command::stringify;
    use ax_rules::day_work::plan_minutes;

    use super::*;

    #[test]
    fn frozen_intervals_keep_minute_precision_timestamps() {
        let (start, end) = day_bounds("2025-11-03").unwrap();
        let day = json!({"workedMs":3_600_000,"events":[
            {"at":"2025-11-03T09:00+09:00","kind":"IN"},
            {"at":"2025-11-03T01:00Z","kind":"OUT"}
        ]});
        assert_eq!(
            frozen_work_segments(&day, start, end),
            Some(vec![json!({"start":540,"end":600})])
        );
    }

    // tests/integration/work-regimes.test.ts의 중간 퇴직자 정산. 마감 합계는 남아도 타각 구간은 없다.
    #[test]
    fn retired_employee_keeps_closed_totals_without_inventing_segments() {
        let date = "2025-11-03";
        let day = RegimePlanDay {
            date: date.into(),
            start: "09:00".into(),
            end: "18:00".into(),
            break_start: Some("12:00".into()),
            break_end: Some("13:00".into()),
        };
        let plan = regime_day_plan(date, Some(&day)).unwrap();
        assert_eq!(plan_minutes(&plan), 480);
        assert_eq!(plan.weekdays, [1]);
        assert_eq!(plan.from, date);
        assert_eq!(plan.to, date);
        let frozen = json!({
            "date": date, "plan": plan, "scheduled": true, "planned": 480, "workedMs": 470 * 60_000,
            "first":"2025-11-03T00:00:00.000Z", "last":"2025-11-03T08:50:00.000Z",
            "status":"complete", "events":[]
        });
        let (start, end) = day_bounds(date).unwrap();
        let fact = frozen_fact(date, &frozen, start, end).unwrap();
        assert_eq!(
            stringify(&fact),
            r#"{"date":"2025-11-03","actualMinutes":470,"paidAbsenceMinutes":0,"approvedAbsenceMinutes":0,"status":"CONFIRMED","first":"2025-11-03T00:00:00.000Z","last":"2025-11-03T08:50:00.000Z","approvedAbsenceSegments":[]}"#
        );
    }

    #[test]
    fn frozen_intervals_keep_milliseconds_and_missing_absence_evidence() {
        let date = "2025-09-08";
        let (start, end) = day_bounds(date).unwrap();
        let mut day = json!({
            "workedMs": 7_200_500, "status": "complete", "leaveMinutes": 120,
            "events":[{"at":"2025-09-07T23:59:59.500Z","kind":"IN"},
                      {"at":"2025-09-08T02:00:00.000Z","kind":"OUT"}]
        });
        let fact = frozen_fact(date, &day, start, end).unwrap();
        assert_eq!(
            fact["workedSegments"],
            json!([{"start": 540.0 - 1.0 / 120.0, "end":660}])
        );
        assert_eq!(fact["actualMinutes"], 120);
        assert!(fact.get("approvedAbsenceSegments").is_none());
        day["events"][1]["at"] = day["events"][0]["at"].clone();
        assert!(frozen_work_segments(&day, start, end).is_none());
    }

    #[test]
    fn boundary_clips_work_and_foreign_punch_interrupts_the_shift() {
        use PunchKind::{Break, In, Out};
        let (work, incomplete) = confirmed_intervals(
            Some(In),
            [
                (10, Some(Break)),
                (20, None),
                (30, Some(In)),
                (50, Some(Out)),
            ],
            0,
            40,
        );
        assert_eq!(
            work,
            [
                Interval { start: 0, end: 10 },
                Interval { start: 30, end: 40 }
            ]
        );
        assert_eq!(incomplete, [Interval { start: 0, end: 21 }]);
    }
}

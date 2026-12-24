//! 근무표 배정, 타각 정정 신청/결정, 월마감. TS `attendance/work.ts`의 `changeWork`.

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    time::{business_date, iso_date, server_time},
    validate::parse_id,
};
use ax_rules::{
    attendance::{
        AttendanceState, PunchKind, day_bounds, format_instant, from_unix_ms, next_punches,
        state_after, unix_ms,
    },
    day_work::{Plan, PriorShift, assign_shift_dates, is_overnight, plan_clock, shift_day},
};
use serde_json::json;
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    Person,
    dto::{ExtraPunch, WorkCommand},
    parse_work_date,
    read::sheet,
    subject,
};
use crate::{
    regime::plans::has_regime_settlement,
    schedule::{lock_work_calendar, read_effective_work_schedule},
};

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "WORK_CONFLICT")
}

async fn ensure_unlocked(
    tx: &mut Tx,
    target: &Person,
    from: &str,
    to: &str,
) -> Result<(), ApiProblem> {
    let closed = sqlx::query_scalar!(
        "SELECT month FROM day_work_closures
         WHERE employee_id = $1 AND org_id = $2 AND month >= $3 AND month <= $4 LIMIT 1",
        target.id,
        target.org_id,
        from.get(..7).ok_or_else(ApiProblem::internal)?,
        to.get(..7).ok_or_else(ApiProblem::internal)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if closed.is_some() {
        return Err(conflict("이미 마감된 월입니다."));
    }
    if has_regime_settlement(tx, target.id, from, to).await? {
        return Err(conflict("근무제 정산이 확정된 기간입니다."));
    }
    Ok(())
}

/// 익일 퇴근 교대는 다음 달 마감과 정산에도 걸릴 수 있다.
async fn ensure_shift_unlocked(tx: &mut Tx, target: &Person, day: &str) -> Result<(), ApiProblem> {
    let schedule = read_effective_work_schedule(tx, target.id, target.org_id, day).await?;
    let last = if is_overnight(schedule.plan.as_ref()) {
        shift_day(day, 1)
    } else {
        day.to_owned()
    };
    ensure_unlocked(tx, target, day, &last).await
}

struct Punch {
    at: i64,
    kind: PunchKind,
    id: Uuid,
    added: bool,
    previous_id: Option<Uuid>,
}

/// 정정 신청과 승인 시 각각 현재 원장에 추가 타각을 병합해 순서와 교대 귀속을 검증한다.
async fn supplement(
    tx: &mut Tx,
    target: &Person,
    day: &str,
    entries: &[ExtraPunch],
    now: OffsetDateTime,
) -> Result<Vec<Punch>, ApiProblem> {
    let schedule = read_effective_work_schedule(tx, target.id, target.org_id, day).await?;
    let overnight = is_overnight(schedule.plan.as_ref());
    if !overnight && entries.iter().any(|e| e.day_offset == Some(1)) {
        return Err(ApiProblem::invalid(
            "익일 퇴근 근무표가 있는 근무일만 익일 타각을 입력할 수 있습니다.",
        ));
    }
    let (start, mut end) = day_bounds(day).ok_or_else(ApiProblem::internal)?;
    if overnight {
        end = day_bounds(&shift_day(day, 1))
            .ok_or_else(ApiProblem::internal)?
            .1;
    }
    let previous = sqlx::query!(
        "SELECT request_id, org_id, kind, at FROM attendance_punches
         WHERE employee_id = $1 AND at < $2 ORDER BY at DESC, seq DESC LIMIT 1",
        target.id,
        from_unix_ms(start)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let rows = sqlx::query!(
        "SELECT request_id, org_id, kind, at FROM attendance_punches
         WHERE employee_id = $1 AND at >= $2 AND at < $3 ORDER BY at, seq",
        target.id,
        from_unix_ms(start),
        from_unix_ms(end)
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let prior = PriorShift {
        kind: previous
            .as_ref()
            .map(|p| PunchKind::parse(&p.kind).ok_or_else(ApiProblem::internal))
            .transpose()?,
        date: previous.as_ref().map(|p| iso_date(business_date(p.at))),
    };
    if rows.iter().any(|r| r.org_id != target.org_id)
        || previous.as_ref().is_some_and(|p| {
            p.org_id != target.org_id && state_after(prior.kind) != AttendanceState::Off
        })
    {
        return Err(ApiProblem::invalid(
            "소속 변경일의 정정은 처리할 수 없습니다.",
        ));
    }
    if schedule.plan.is_none() && schedule.regime.is_none() && rows.is_empty() {
        return Err(ApiProblem::invalid(
            "근무표 또는 원래 타각이 있는 날짜를 선택하세요.",
        ));
    }
    let mut merged = Vec::with_capacity(rows.len() + entries.len());
    for row in rows {
        merged.push(Punch {
            at: unix_ms(row.at),
            kind: PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal)?,
            id: row.request_id,
            added: false,
            previous_id: None,
        });
    }
    let now = unix_ms(now);
    for entry in entries {
        let at = start + plan_clock(&entry.time, entry.day_offset) * 60_000;
        if at > now || merged.iter().any(|p| p.at == at) {
            return Err(ApiProblem::invalid("미래 시각 또는 중복된 타각입니다."));
        }
        merged.push(Punch {
            at,
            kind: entry.kind,
            id: Uuid::new_v4(),
            added: true,
            previous_id: None,
        });
    }
    merged.sort_by_key(|e| e.at);
    let mut last = prior.kind;
    let mut previous_id = previous.map(|p| p.request_id);
    for event in &mut merged {
        if !next_punches(state_after(last)).contains(&event.kind) {
            return Err(conflict("기존 기록과 정정 시각의 순서를 확인하세요."));
        }
        event.previous_id = previous_id;
        last = Some(event.kind);
        previous_id = Some(event.id);
    }
    let next = sqlx::query_scalar!(
        "SELECT kind FROM attendance_punches WHERE employee_id = $1 AND at >= $2
         ORDER BY at, seq LIMIT 1",
        target.id,
        from_unix_ms(end)
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if let Some(next) = next {
        let kind = PunchKind::parse(&next).ok_or_else(ApiProblem::internal)?;
        if !next_punches(state_after(last)).contains(&kind) {
            return Err(conflict("다음 근무 기록과 연결되지 않습니다."));
        }
    } else if end <= now && state_after(last) != AttendanceState::Off {
        return Err(conflict("지난 근무일의 퇴근 시각도 입력하세요."));
    }
    let yesterday = shift_day(day, -1);
    let before = read_effective_work_schedule(tx, target.id, target.org_id, &yesterday).await?;
    let timeline: Vec<_> = merged
        .iter()
        .map(|e| (format_instant(e.at), e.kind))
        .collect();
    let owners = assign_shift_dates(&timeline, &prior, |date| {
        if date == day {
            overnight
        } else {
            date == yesterday && is_overnight(before.plan.as_ref())
        }
    });
    if merged
        .iter()
        .zip(owners)
        .any(|(e, owner)| e.added && owner != day)
    {
        return Err(ApiProblem::invalid(
            "다른 근무일의 교대에 속한 타각입니다. 출근한 근무일로 신청하세요.",
        ));
    }
    merged.retain(|e| e.added);
    Ok(merged)
}

struct Change {
    target: Person,
    actor_id: Uuid,
    is_self: bool,
    now: OffsetDateTime,
}

impl Change {
    // 네 변경 함수 모두 새로 반영하면 true, 같은 요청의 재전송이면 false를 반환한다.
    async fn assign(&self, tx: &mut Tx, id: Uuid, mut plan: Plan) -> Result<bool, ApiProblem> {
        let target = &self.target;
        plan.weekdays.sort_unstable();
        let value = json!(plan);
        let same = sqlx::query!(
            r#"SELECT employee_id, assigned_by, start_date::text AS "start!", end_date::text AS "end!", plan
               FROM day_work_plans WHERE id = $1"#,
            id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if let Some(row) = same {
            // TS는 요청에 있는 키만 비교한다. 생략한 익일 표시가 기존 행에 있을 수 있다.
            if row.employee_id == target.id
                && row.assigned_by == self.actor_id
                && row.start == plan.from
                && row.end == plan.to
                && value
                    .as_object()
                    .is_some_and(|fields| fields.iter().all(|(k, v)| row.plan.get(k) == Some(v)))
            {
                return Ok(false);
            }
            return Err(conflict("요청 ID가 이미 사용되었습니다."));
        }
        if plan.from < target.hire_date {
            return Err(ApiProblem::invalid("입사일 이후 기간을 선택하세요."));
        }
        if target.retired_on.as_ref().is_some_and(|end| &plan.to > end) {
            return Err(ApiProblem::invalid(
                "퇴직일 이후 근무표는 등록할 수 없습니다.",
            ));
        }
        let next_day = shift_day(&plan.to, 1);
        let overnight = is_overnight(Some(&plan));
        ensure_unlocked(
            tx,
            target,
            &plan.from,
            if overnight { &next_day } else { &plan.to },
        )
        .await?;
        let neighbors = sqlx::query!(
            r#"SELECT start_date::text AS "start!", plan AS "plan: Json<Plan>" FROM day_work_plans
               WHERE employee_id = $1 AND org_id = $2
                 AND (end_date = $3::text::date OR start_date = $4::text::date)"#,
            target.id,
            target.org_id,
            shift_day(&plan.from, -1),
            next_day
        )
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        // 앞뒤 근무표의 시각만으로 겹침을 판단한다. 요일과 휴무일은 고려하지 않는다.
        if neighbors.iter().any(|row| {
            if row.start > plan.to {
                overnight && plan_clock(&plan.end, None) > plan_clock(&row.plan.start, None)
            } else {
                is_overnight(Some(&row.plan))
                    && plan_clock(&row.plan.end, None) > plan_clock(&plan.start, None)
            }
        }) {
            return Err(conflict(
                "앞뒤 근무표의 익일 퇴근 시각과 출근 시각이 겹칩니다.",
            ));
        }
        let assigned = sqlx::query_scalar!(
            "SELECT id FROM work_regime_assignments WHERE employee_id = $1
             AND starts_on <= $2::text::date AND ends_on >= $3::text::date LIMIT 1",
            target.id,
            plan.to,
            plan.from
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if assigned.is_some() {
            return Err(conflict("배정된 근무제와 기본 근무표 기간이 겹칩니다."));
        }
        let overlap = sqlx::query_scalar!(
            "SELECT id FROM day_work_plans WHERE employee_id = $1 AND org_id = $2
             AND start_date <= $3::text::date AND end_date >= $4::text::date LIMIT 1",
            target.id,
            target.org_id,
            plan.to,
            plan.from
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if overlap.is_some() {
            return Err(conflict("이미 배정된 근무표와 기간이 겹칩니다."));
        }
        sqlx::query!(
            "INSERT INTO day_work_plans (id, employee_id, org_id, start_date, end_date, plan, assigned_by)
             VALUES ($1, $2, $3, $4::text::date, $5::text::date, $6, $7)",
            id, target.id, target.org_id, plan.from, plan.to, value, self.actor_id
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(true)
    }

    // 교대는 출근일에 귀속되지만 퇴직일은 실제 타각 날짜로 확인한다.
    fn after_retirement(&self, day: &str, entries: &[ExtraPunch]) -> bool {
        self.target.retired_on.as_deref().is_some_and(|last| {
            day > last || (day == last && entries.iter().any(|e| e.day_offset == Some(1)))
        })
    }

    async fn request(
        &self,
        tx: &mut Tx,
        id: Uuid,
        day: &str,
        reason: &str,
        entries: &[ExtraPunch],
    ) -> Result<bool, ApiProblem> {
        let target = &self.target;
        let same = sqlx::query!(
            r#"SELECT employee_id, requested_by, day::text AS "day!", reason, entries AS "entries: Json<Vec<ExtraPunch>>"
               FROM punch_corrections WHERE id = $1"#,
            id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if let Some(row) = same {
            if row.employee_id == target.id
                && row.requested_by == self.actor_id
                && row.day == day
                && row.reason == reason
                && row.entries.len() == entries.len()
                && row.entries.iter().zip(entries).all(|(a, b)| {
                    a.kind == b.kind
                        && a.time == b.time
                        && a.day_offset.unwrap_or(0) == b.day_offset.unwrap_or(0)
                })
            {
                return Ok(false);
            }
            return Err(conflict("요청 ID가 이미 사용되었습니다."));
        }
        if day > iso_date(business_date(self.now)).as_str()
            || day < target.hire_date.as_str()
            || self.after_retirement(day, entries)
        {
            return Err(ApiProblem::invalid("정정 가능한 근무일을 선택하세요."));
        }
        ensure_shift_unlocked(tx, target, day).await?;
        let pending = sqlx::query_scalar!(
            "SELECT id FROM punch_corrections
             WHERE employee_id = $1 AND day = $2::text::date AND status = 'pending' LIMIT 1",
            target.id,
            day
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if pending.is_some() {
            return Err(conflict("같은 날의 정정 신청이 대기 중입니다."));
        }
        supplement(tx, target, day, entries, self.now).await?;
        sqlx::query!(
            "INSERT INTO punch_corrections (id, employee_id, org_id, requested_by, day, reason, entries)
             VALUES ($1, $2, $3, $4, $5::text::date, $6, $7)",
            id, target.id, target.org_id, self.actor_id, day, reason, json!(entries)
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(true)
    }

    async fn decide(&self, tx: &mut Tx, id: Uuid, approve: bool) -> Result<bool, ApiProblem> {
        let target = &self.target;
        let fix = sqlx::query!(
            r#"SELECT requested_by, status, decided_by, day::text AS "day!", entries AS "entries: Json<Vec<ExtraPunch>>"
               FROM punch_corrections WHERE id = $1 AND org_id = $2 AND employee_id = $3 FOR UPDATE"#,
            id, target.org_id, target.id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::not_found("정정 신청을 찾을 수 없습니다."))?;
        if self.is_self || fix.requested_by == self.actor_id {
            return Err(ApiProblem::forbidden(
                "본인의 정정 신청을 처리할 수 없습니다.",
            ));
        }
        let status = if approve { "approved" } else { "rejected" };
        if fix.status != "pending" {
            if fix.status == status && fix.decided_by == Some(self.actor_id) {
                return Ok(false);
            }
            return Err(conflict("이미 처리된 정정 신청입니다."));
        }
        ensure_shift_unlocked(tx, target, &fix.day).await?;
        if approve {
            if self.after_retirement(&fix.day, &fix.entries) {
                return Err(ApiProblem::invalid(
                    "퇴직일 이후 타각 정정을 승인할 수 없습니다.",
                ));
            }
            let additions = supplement(tx, target, &fix.day, &fix.entries, self.now).await?;
            for event in additions {
                sqlx::query!(
                    "INSERT INTO attendance_punches (request_id, employee_id, org_id, actor_id, kind, at, previous_id, correction_id)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
                    event.id, target.id, target.org_id, self.actor_id, event.kind.as_str(),
                    from_unix_ms(event.at), event.previous_id, id
                )
                .execute(&mut **tx)
                .await
                .map_err(|e| db_error(&e))?;
            }
        }
        sqlx::query!(
            "UPDATE punch_corrections SET status = $2, decided_by = $3, decided_at = $4 WHERE id = $1",
            id, status, self.actor_id, self.now
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(true)
    }

    async fn close(&self, tx: &mut Tx, month: &str, version: &str) -> Result<bool, ApiProblem> {
        let date = parse_work_date(&format!("{month}-01"))?;
        let target = &self.target;
        lock_work_calendar(tx, &target.org_id.to_string()).await?;
        let result = sheet(tx, target, &date, self.now, self.is_self).await?;
        if result.version != version {
            return Err(conflict("집계가 변경되었습니다. 다시 조회하세요."));
        }
        if result.closed_at.is_some() {
            return Ok(false);
        }
        if !result.can_close {
            return Err(conflict("종료된 월의 근무표와 미확정 기록을 확인하세요."));
        }
        sqlx::query!(
            "INSERT INTO day_work_closures (employee_id, org_id, month, days, version, closed_by, closed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)",
            target.id, target.org_id, month, result.month, result.version, self.actor_id, self.now
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        Ok(true)
    }
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: WorkCommand,
) -> Result<(), ApiProblem> {
    let employee_no = match &cmd {
        WorkCommand::Request { .. } => None,
        WorkCommand::Assign { employee_no, .. }
        | WorkCommand::Decide { employee_no, .. }
        | WorkCommand::Close { employee_no, .. } => Some(employee_no.as_str()),
    };
    let mut tx = ax_kernel::db::begin(pool).await.map_err(|e| db_error(&e))?;
    let (target, actor_id, is_self) = subject(&mut tx, session, employee_no, true).await?;
    let now = server_time(&mut tx).await?;
    let work = Change {
        target,
        actor_id,
        is_self,
        now,
    };
    let (applied, action, audit_id) = match cmd {
        WorkCommand::Assign { id, plan, .. } => (
            work.assign(&mut tx, parse_id(&id)?, plan).await?,
            "attendance.assign",
            id,
        ),
        WorkCommand::Request {
            id,
            day,
            reason,
            entries,
        } => (
            work.request(&mut tx, parse_id(&id)?, &day, &reason, &entries)
                .await?,
            "attendance.request",
            id,
        ),
        WorkCommand::Decide { id, approve, .. } => {
            let id = parse_id(&id)?;
            (
                work.decide(&mut tx, id, approve).await?,
                "attendance.decide",
                id.to_string(),
            )
        }
        WorkCommand::Close { month, version, .. } => (
            work.close(&mut tx, &month, &version).await?,
            "attendance.close",
            work.target.id.to_string(),
        ),
    };
    if applied {
        let mut event = AuditEvent::new(session, action, AuditOutcome::Success);
        event.actor_id = Some(actor_id);
        event.subject_ids = vec![work.target.id.to_string(), audit_id];
        audit::write(&mut tx, event).await?;
    }
    tx.commit().await.map_err(|e| db_error(&e))
}

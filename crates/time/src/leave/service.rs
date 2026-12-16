//! 휴가 변경과 재인가. TS `packages/server/leave/service.ts`의 authorize, changeLeave.

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{self, Tx, db_error},
    lock,
    time::{Clock, business_date, iso_date},
    validate::parse_id,
    version,
    write::{self, RowLock},
};
use ax_rules::{
    attendance::parse_date,
    day_work::{LeaveSegment, is_overnight, plan_clock, plan_minutes, shift_day},
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::Date;
use uuid::Uuid;

use super::{
    LeavePolicy,
    accrual_ledger::get_statutory_lots,
    calculation::{leave_segments, overlap, segment_minutes},
    dto::LeaveCommand,
    read_balance,
};
use crate::{
    policy,
    regime::plans::has_regime_settlement,
    schedule::{lock_work_calendar, read_effective_work_schedule},
};

const OPERATION: &str = "leave.change";

pub(super) struct Access {
    pub actor: Actor,
    pub can_self: bool,
    pub can_manage: bool,
    pub all: bool,
}

pub(super) fn denied() -> ApiProblem {
    ApiProblem::forbidden("휴가를 처리할 권한 또는 사원 연결을 확인하세요.")
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "LEAVE_CONFLICT")
}

pub(super) async fn authorize(
    tx: &mut Tx,
    session: &Actor,
    writing: bool,
) -> Result<Access, ApiProblem> {
    let row_lock = if writing {
        lock::xact_text(tx, &session.actor_id.to_string()).await?;
        RowLock::NoKeyUpdate
    } else {
        RowLock::Unlocked
    };
    let actor = write::reload(tx, session, row_lock, policy)
        .await?
        .filter(|a| a.authz_version == session.authz_version && a.data_scope == session.data_scope)
        .ok_or_else(denied)?;
    let all = actor.data_scope == DataScope::All;
    let can_self = write::has(session, &actor, Permission::LeaveSelf)
        && actor.employee_id.is_some()
        && actor.org_id.is_some();
    let can_manage = write::has(session, &actor, Permission::LeaveManage)
        && (all || (actor.data_scope == DataScope::Org && actor.org_id.is_some()));
    if !can_self && !can_manage {
        return Err(denied());
    }
    Ok(Access {
        actor,
        can_self,
        can_manage,
        all,
    })
}

struct Employee {
    id: Uuid,
    org_id: Uuid,
    hire_date: Date,
    retired_on: Option<Date>,
}

async fn lock_employee(tx: &mut Tx, employee_id: Uuid) -> Result<Employee, ApiProblem> {
    sqlx::query_as!(
        Employee,
        "SELECT id, org_id, hire_date, retired_on FROM employees
         WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
        employee_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("사원을 찾을 수 없습니다."))
}

// 익일 휴가는 시작일과 종료일이 속한 달 모두 마감 여부를 확인한다.
async fn ensure_open_month(
    tx: &mut Tx,
    employee_id: Uuid,
    day: &str,
    end_day_offset: u8,
) -> Result<(), ApiProblem> {
    let end_day = shift_day(day, i64::from(end_day_offset));
    let closed = sqlx::query_scalar!(
        "SELECT month FROM day_work_closures WHERE employee_id = $1 AND month IN ($2, $3) LIMIT 1",
        employee_id,
        day.get(..7).unwrap_or_default(),
        end_day.get(..7).unwrap_or_default()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if closed.is_some() {
        return Err(conflict("근태가 마감된 월의 휴가는 변경할 수 없습니다."));
    }
    if has_regime_settlement(tx, employee_id, day, day).await? {
        return Err(conflict(
            "근무제 정산이 확정된 날짜의 휴가는 변경할 수 없습니다.",
        ));
    }
    Ok(())
}

struct Period<'a> {
    date: &'a str,
    start: &'a str,
    end: &'a str,
    start_offset: u8,
    end_offset: u8,
}

async fn calculate(
    tx: &mut Tx,
    employee: &Employee,
    period: &Period<'_>,
) -> Result<(i64, Vec<LeaveSegment>), ApiProblem> {
    if plan_clock(period.start, Some(period.start_offset))
        >= plan_clock(period.end, Some(period.end_offset))
    {
        return Err(ApiProblem::invalid(
            "종료 시각은 시작 시각보다 늦어야 합니다.",
        ));
    }
    lock_work_calendar(tx, &employee.org_id.to_string()).await?;
    let schedule =
        read_effective_work_schedule(tx, employee.id, employee.org_id, period.date).await?;
    let plan = schedule.plan.as_ref();
    if (period.start_offset != 0 || period.end_offset != 0) && !is_overnight(plan) {
        return Err(ApiProblem::invalid(
            "익일 시각은 익일 퇴근 근무표가 있는 날짜만 선택할 수 있습니다.",
        ));
    }
    let segments = leave_segments(
        plan,
        period.date,
        period.start,
        period.end,
        period.start_offset,
        period.end_offset,
    );
    let covered = segment_minutes(&segments);
    if covered == 0 {
        return Err(ApiProblem::invalid(
            "근무표의 예정 근로시간에 포함되는 구간을 선택하세요.",
        ));
    }
    let minutes = schedule
        .regime
        .and_then(|r| r.standard_day_minutes)
        .filter(|m| *m != 0 && plan.is_some_and(|p| plan_minutes(p) == covered))
        .unwrap_or(covered);
    Ok((minutes, segments))
}

struct Change {
    id: Uuid,
    subjects: Vec<Uuid>,
    fields: Vec<&'static str>,
}

async fn apply(
    tx: &mut Tx,
    access: &Access,
    cmd: &LeaveCommand,
    clock: Clock,
) -> Result<Change, ApiProblem> {
    let actor = &access.actor;
    match cmd {
        LeaveCommand::CreatePolicy {
            year,
            code,
            name,
            unit,
            ..
        } => {
            if !access.can_manage || !access.all {
                return Err(denied());
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO leave_policies (year, code, name, unit)
                 VALUES ($1::bigint::int, $2, $3, $4::bigint::int)
                 ON CONFLICT DO NOTHING RETURNING id",
                *year,
                code,
                name,
                *unit
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("같은 연도에 이미 등록된 휴가 코드입니다."))?;
            Ok(Change {
                id,
                subjects: vec![id],
                fields: vec!["year", "code", "name", "unit"],
            })
        }
        LeaveCommand::Carry {
            employee_id,
            source_policy_id,
            target_policy_id,
            minutes,
            limit_minutes,
            valid_through,
            ..
        } => {
            // 이월은 재전송 여부를 확인하기 전부터 전사 관리 권한이 필요하다.
            let employee = lock_employee(tx, parse_id(employee_id)?).await?;
            if employee.retired_on.is_some() {
                return Err(conflict("퇴직 사원에게 휴가를 이월할 수 없습니다."));
            }
            let policies = sqlx::query_as!(
                LeavePolicy,
                "SELECT id, year, code, name, unit FROM leave_policies WHERE id IN ($1, $2)",
                parse_id(source_policy_id)?,
                parse_id(target_policy_id)?
            )
            .fetch_all(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            // TS는 조회된 소문자 UUID 문자열을 입력 원문과 대조한다.
            let source = policies
                .iter()
                .find(|p| p.id.to_string() == *source_policy_id);
            let target = policies
                .iter()
                .find(|p| p.id.to_string() == *target_policy_id);
            let today = business_date(clock.now(tx).await?);
            let invalid_policy =
                || ApiProblem::invalid("같은 코드의 전년도 기준과 현재 연도 기준을 선택하세요.");
            let (Some(source), Some(target)) = (source, target) else {
                return Err(invalid_policy());
            };
            if source.code != target.code
                || source.year.checked_add(1) != Some(target.year)
                || target.year != today.year()
            {
                return Err(invalid_policy());
            }
            if *valid_through < iso_date(today) || *valid_through > format!("{}-12-31", target.year)
            {
                return Err(ApiProblem::invalid(
                    "이월 유효기한은 오늘부터 대상 연도 말일까지입니다.",
                ));
            }
            if minutes > limit_minutes {
                return Err(ApiProblem::invalid(
                    "이월할 시간이 입력한 한도를 초과합니다.",
                ));
            }
            let remaining = read_balance(tx, employee.id, source, today).await?;
            let duplicate = || conflict("이 직원의 해당 전년도 휴가는 이미 이월했습니다.");
            if remaining.carried_out != 0 {
                return Err(duplicate());
            }
            if *minutes > remaining.regular_available {
                return Err(conflict("이월 가능한 전년도 부여 잔액이 부족합니다."));
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO leave_carryovers
                 (employee_id, source_policy_id, target_policy_id, minutes, limit_minutes, valid_through, actor_id)
                 VALUES ($1, $2, $3, $4::bigint::int, $5::bigint::int, $6::text::date, $7)
                 ON CONFLICT DO NOTHING RETURNING id",
                employee.id, source.id, target.id, *minutes, *limit_minutes, valid_through, actor.actor_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(duplicate)?;
            Ok(Change {
                id,
                subjects: vec![employee.id, source.id, target.id, id],
                fields: vec![
                    "sourcePolicyId",
                    "targetPolicyId",
                    "minutes",
                    "limitMinutes",
                    "validThrough",
                ],
            })
        }
        LeaveCommand::Grant {
            employee_id,
            policy_id,
            minutes,
            ..
        } => {
            if !access.can_manage {
                return Err(denied());
            }
            let (employee, policy) =
                employee_policy(tx, access, parse_id(employee_id)?, policy_id, access.all).await?;
            if employee.retired_on.is_some() {
                return Err(conflict("퇴직 사원에게 휴가를 부여할 수 없습니다."));
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO leave_grants (policy_id, employee_id, actor_id, minutes)
                 VALUES ($1, $2, $3, $4::bigint::int) RETURNING id",
                policy.id,
                employee.id,
                actor.actor_id,
                *minutes
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(Change {
                id,
                subjects: vec![employee.id, id],
                fields: vec!["minutes"],
            })
        }
        LeaveCommand::Request {
            policy_id,
            date,
            start,
            end,
            start_day_offset,
            end_day_offset,
            reason,
            ..
        } => {
            if !access.can_self {
                return Err(denied());
            }
            let (employee, policy) = employee_policy(
                tx,
                access,
                actor.employee_id.ok_or_else(denied)?,
                policy_id,
                false,
            )
            .await?;
            let period = Period {
                date,
                start,
                end,
                start_offset: start_day_offset.unwrap_or(0),
                end_offset: end_day_offset.unwrap_or(0),
            };
            request_leave(tx, actor, &employee, &policy, period, reason, clock).await
        }
        LeaveCommand::Approve {
            leave_id,
            row_version,
            ..
        }
        | LeaveCommand::Reject {
            leave_id,
            row_version,
            ..
        }
        | LeaveCommand::Cancel {
            leave_id,
            row_version,
            ..
        } => decide(tx, access, cmd, parse_id(leave_id)?, *row_version).await,
    }
}

async fn employee_policy(
    tx: &mut Tx,
    access: &Access,
    employee_id: Uuid,
    policy_id: &str,
    all: bool,
) -> Result<(Employee, LeavePolicy), ApiProblem> {
    let employee = lock_employee(tx, employee_id).await?;
    if !all && Some(employee.org_id) != access.actor.org_id {
        return Err(denied());
    }
    let policy = sqlx::query_as!(
        LeavePolicy,
        "SELECT id, year, code, name, unit FROM leave_policies WHERE id = $1",
        parse_id(policy_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("휴가 기준을 다시 선택하세요."))?;
    Ok((employee, policy))
}

async fn request_leave(
    tx: &mut Tx,
    actor: &Actor,
    employee: &Employee,
    policy: &LeavePolicy,
    period: Period<'_>,
    reason: &str,
    clock: Clock,
) -> Result<Change, ApiProblem> {
    let date = parse_date(period.date).ok_or_else(ApiProblem::internal)?;
    if date.year() != policy.year
        || date < employee.hire_date
        || employee.retired_on.is_some_and(|last| date > last)
    {
        return Err(ApiProblem::invalid(
            "휴가 기준 연도의 입사일 이후 날짜를 선택하세요.",
        ));
    }
    ensure_open_month(tx, employee.id, period.date, period.end_offset).await?;
    let (minutes, segments) = calculate(tx, employee, &period).await?;
    if minutes % i64::from(policy.unit) != 0 {
        return Err(ApiProblem::invalid(
            "휴가 시간은 기준 사용 단위의 배수여야 합니다.",
        ));
    }
    let existing = sqlx::query_scalar!(
        r#"SELECT segments AS "segments: Json<Vec<LeaveSegment>>" FROM leave_requests
           WHERE employee_id = $1 AND leave_date = $2 AND status IN ('PENDING', 'APPROVED')"#,
        employee.id,
        date
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if existing.iter().any(|Json(other)| overlap(other, &segments)) {
        return Err(conflict("이미 신청하거나 승인된 휴가와 시간이 겹칩니다."));
    }
    let today = business_date(clock.now(tx).await?);
    let balance = read_balance(tx, employee.id, policy, today).await?;
    let carry_limit = balance
        .carry_valid_through
        .as_deref()
        .filter(|limit| period.date <= *limit);
    let from_carry = if carry_limit.is_some() {
        balance.carried_in - balance.carry_pending - balance.carry_used - balance.carry_expired
    } else {
        0
    };
    let lots = get_statutory_lots(tx, employee.id, &policy.code, date, today).await?;
    if minutes
        > balance.regular_available + from_carry + lots.iter().map(|lot| lot.available).sum::<i64>()
    {
        return Err(conflict("신청 가능한 휴가 잔액이 부족합니다."));
    }
    // 법정 발생분의 만료 순서를 유지하고, 만료일이 같으면 이월분을 나중에 쓴다.
    let mut sources: Vec<_> = lots
        .into_iter()
        .map(|lot| (lot.valid_through, Some(lot.id), lot.available))
        .collect();
    if let Some(limit) = carry_limit.filter(|_| from_carry > 0) {
        sources.push((
            parse_date(limit).ok_or_else(ApiProblem::internal)?,
            None,
            from_carry,
        ));
        sources.sort_by_key(|(limit, _, _)| *limit);
    }
    let mut unallocated = minutes;
    let mut carry_minutes = 0;
    let mut entitlements = Vec::new();
    let mut amounts = Vec::new();
    for (_, source, available) in sources {
        let part = unallocated.min(available);
        if part == 0 {
            continue;
        }
        if let Some(id) = source {
            entitlements.push(id);
            amounts.push(part);
        } else {
            carry_minutes = part;
        }
        unallocated -= part;
    }
    let id = sqlx::query_scalar!(
        r#"INSERT INTO leave_requests
           (policy_id, employee_id, actor_id, org_id, leave_date, "start", "end",
            start_day_offset, end_day_offset, reason, carry_minutes, minutes, segments)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::bigint::int, $12::bigint::int, $13)
           RETURNING id"#,
        policy.id,
        employee.id,
        actor.actor_id,
        employee.org_id,
        date,
        period.start,
        period.end,
        i16::from(period.start_offset),
        i16::from(period.end_offset),
        reason,
        carry_minutes,
        minutes,
        json!(segments)
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut fields = vec!["minutes", "status"];
    if carry_minutes != 0 {
        fields.push("carryMinutes");
    }
    if !entitlements.is_empty() {
        sqlx::query!(
            "INSERT INTO leave_statutory_allocations (entitlement_id, request_id, minutes)
             SELECT entitlement_id, $1, minutes::int
             FROM UNNEST($2::uuid[], $3::bigint[]) AS parts(entitlement_id, minutes)",
            id,
            &entitlements,
            &amounts
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        fields.push("statutoryAllocations");
    }
    Ok(Change {
        id,
        subjects: vec![employee.id, id],
        fields,
    })
}

async fn decide(
    tx: &mut Tx,
    access: &Access,
    cmd: &LeaveCommand,
    id: Uuid,
    row_version: i64,
) -> Result<Change, ApiProblem> {
    let cancel = matches!(cmd, LeaveCommand::Cancel { .. });
    if !(access.can_manage || cancel && access.can_self) {
        return Err(denied());
    }
    let employee_id =
        sqlx::query_scalar!("SELECT employee_id FROM leave_requests WHERE id = $1", id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| ApiProblem::not_found("휴가 신청을 찾을 수 없습니다."))?;
    let employee = lock_employee(tx, employee_id).await?;
    let row = sqlx::query!(
        r#"SELECT org_id, actor_id, row_version, status::text AS "status!", leave_date, "start", "end",
                  start_day_offset, end_day_offset, minutes, segments AS "segments: Json<Vec<LeaveSegment>>"
           FROM leave_requests WHERE id = $1"#,
        id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let actor = &access.actor;
    let managed = access.can_manage
        && (access.all
            || (Some(employee.org_id) == actor.org_id && Some(row.org_id) == actor.org_id));
    let own = access.can_self
        && Some(employee.id) == actor.employee_id
        && Some(employee.org_id) == actor.org_id;
    let permitted = if cancel {
        managed || own
    } else {
        managed && !own && row.actor_id != actor.actor_id
    };
    if !permitted {
        return Err(denied());
    }
    if i64::from(row.row_version) != row_version {
        return Err(conflict("휴가 상태가 변경되었습니다. 다시 조회하세요."));
    }
    if row.status != "PENDING" && !(cancel && row.status == "APPROVED") {
        return Err(conflict("현재 휴가 상태에서 처리할 수 없습니다."));
    }
    let date = iso_date(row.leave_date);
    let end_offset = u8::try_from(row.end_day_offset).map_err(|_| ApiProblem::internal())?;
    ensure_open_month(tx, employee.id, &date, end_offset).await?;
    let status = if matches!(cmd, LeaveCommand::Approve { .. }) {
        if employee
            .retired_on
            .is_some_and(|last| row.leave_date > last)
        {
            return Err(conflict("퇴직일 이후 휴가는 승인할 수 없습니다."));
        }
        if employee.org_id != row.org_id {
            return Err(conflict(
                "사원의 소속이 바뀌었습니다. 신청을 다시 등록하세요.",
            ));
        }
        let period = Period {
            date: &date,
            start: &row.start,
            end: &row.end,
            start_offset: u8::try_from(row.start_day_offset).map_err(|_| ApiProblem::internal())?,
            end_offset,
        };
        let (minutes, segments) = calculate(tx, &employee, &period).await?;
        if minutes != i64::from(row.minutes) || segments != row.segments.0 {
            return Err(conflict("근무표가 변경되었습니다. 신청을 다시 등록하세요."));
        }
        "APPROVED"
    } else if cancel {
        "CANCELLED"
    } else {
        "REJECTED"
    };
    sqlx::query!(
        "UPDATE leave_requests SET status = $2::text::leave_status, row_version = $3 WHERE id = $1",
        id,
        status,
        version::next(row.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(Change {
        id,
        subjects: vec![employee.id, id],
        fields: vec!["status"],
    })
}

async fn execute(
    tx: &mut Tx,
    session: &Actor,
    cmd: &LeaveCommand,
    clock: Clock,
    action: &str,
) -> Result<Value, ApiProblem> {
    let access = authorize(tx, session, true).await?;
    if matches!(cmd, LeaveCommand::Carry { .. }) && !(access.can_manage && access.all) {
        return Err(denied());
    }
    let actor = &access.actor;
    let hash = command::digest(&cmd.hash_input());
    let request_id = cmd.request_id();
    if let Some(existing) = command::lookup(tx, actor.actor_id, OPERATION, request_id).await? {
        if existing.authz_version != actor.authz_version {
            return Err(denied());
        }
        if existing.payload_hash != hash {
            return Err(conflict("요청 ID가 다른 내용에 사용되었습니다."));
        }
        return Ok(existing.result);
    }
    let change = apply(tx, &access, cmd, clock).await?;
    let result = json!({ "id": change.id });
    command::store(
        tx,
        actor.actor_id,
        OPERATION,
        request_id,
        &hash,
        actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(actor, action, AuditOutcome::Success);
    event.subject_ids = change
        .subjects
        .into_iter()
        .map(|id| id.to_string())
        .collect();
    event.changed_fields = change.fields.into_iter().map(str::to_owned).collect();
    audit::write(tx, event).await?;
    Ok(result)
}

/// 변경과 성공 감사는 한 트랜잭션에서 확정한다. 실패 감사는 원래 트랜잭션이 끝난 뒤에 쓴다.
pub async fn change_leave(
    pool: &PgPool,
    session: &Actor,
    cmd: LeaveCommand,
    clock: Clock,
) -> Result<Value, ApiProblem> {
    let action = format!("leave.{}", cmd.action());
    let result = async {
        let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
        let value = execute(&mut tx, session, &cmd, clock, &action).await?;
        tx.commit().await.map_err(|e| db_error(&e))?;
        Ok::<_, ApiProblem>(value)
    }
    .await;
    if let Err(problem) = &result {
        let outcome = if problem.status == StatusCode::FORBIDDEN {
            AuditOutcome::Denied
        } else {
            AuditOutcome::Failed
        };
        audit::write_failure(pool, AuditEvent::new(session, &action, outcome)).await?;
    }
    result
}

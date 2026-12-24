//! 기본급 프로필은 계정과 사원을 잠근 뒤 요청 번호를 확인한다.
use super::dto::*;
use crate::{
    payroll::{
        access::{manager_access, scoped_org},
        profile::{PayrollProfileResult, audit_read, employee_missing, scoped_employee},
    },
    policy,
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{self, Tx, db_error},
    rules::like_contains,
    time::{db_today, iso_date, timestamp},
    validate::parse_id,
    version,
    write::{self, RowLock},
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const OPERATION: &str = "payroll.profile";
const PAGE_SIZE: usize = 25;

fn denied() -> ApiProblem {
    ApiProblem::forbidden("기본급 이력을 열람하거나 변경할 권한이 없습니다.")
}
fn missing() -> ApiProblem {
    ApiProblem::not_found("기본급 이력을 찾을 수 없습니다.")
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PAYROLL_PROFILE_CONFLICT")
}

async fn authorize(
    tx: &mut Tx,
    session: &Actor,
    writing: bool,
) -> Result<(Actor, Option<Uuid>, bool), ApiProblem> {
    if !session.permissions.contains(&Permission::PayrollManage) {
        return Err(denied());
    }
    let lock = if writing {
        RowLock::NoKeyUpdate
    } else {
        RowLock::Unlocked
    };
    let current = write::reload(tx, session, lock, policy)
        .await?
        .filter(|a| a.authz_version == session.authz_version && a.data_scope == session.data_scope)
        .ok_or_else(denied)?;
    let can_write = manager_access(session, &current, writing).map_err(|_| denied())?;
    let org = scoped_org(&current).map_err(|_| denied())?;
    Ok((current, org, can_write))
}

fn can_cancel(write: bool, status: &str, source: &str, effective: &str, today: &str) -> bool {
    write && status == "ACTIVE" && source == "HR" && effective > today
}

async fn profiles(
    tx: &mut Tx,
    employee: Uuid,
    org: Option<Uuid>,
    today: &str,
    can_write: bool,
    as_of: Option<&str>,
    page: i64,
) -> Result<Vec<PayrollProfile>, ApiProblem> {
    let size = PAGE_SIZE as i64;
    let limit = if as_of.is_some() { 1 } else { size + 1 };
    let rows = sqlx::query!(
        r#"SELECT id,effective_from,monthly_salary::text AS "monthly_salary!",evidence_ref,reason,row_version,
             status::text AS "status!",source::text AS "source!",cancellation_reason,created_at,cancelled_at
           FROM payroll_profiles
           WHERE employee_id=$1 AND ($2::uuid IS NULL OR org_id=$2)
             AND ($3::text IS NULL OR (status='ACTIVE' AND effective_from <= $3::text::date))
           ORDER BY effective_from DESC,created_at DESC,id DESC LIMIT $4 OFFSET $5"#,
        employee,
        org,
        as_of,
        limit,
        (page - 1) * size
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|row| {
            let effective_from = iso_date(row.effective_from);
            let can_cancel =
                can_cancel(can_write, &row.status, &row.source, &effective_from, today);
            Ok(PayrollProfile {
                id: row.id,
                effective_from,
                monthly_salary: row.monthly_salary,
                evidence_ref: row.evidence_ref,
                reason: row.reason,
                row_version: row.row_version,
                status: row.status,
                source: row.source,
                cancellation_reason: row.cancellation_reason,
                can_cancel,
                created_at: timestamp(row.created_at)?,
                cancelled_at: row.cancelled_at.map(timestamp).transpose()?,
            })
        })
        .collect()
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: PayrollProfileQuery,
) -> Result<PayrollProfileOverview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let (actor, org, can_write) = authorize(&mut tx, session, false).await?;
    let (_, today) = db_today(&mut tx).await?;
    let as_of = query.as_of.unwrap_or_else(|| today.clone());
    let employees = if query.employee.is_empty() {
        vec![]
    } else {
        sqlx::query_as!(
            PayrollProfileEmployee,
            "SELECT e.id,e.employee_no,e.name,o.name AS org_name FROM employees e JOIN organizations o ON o.id=e.org_id
             WHERE e.deleted_at IS NULL AND ($1::uuid IS NULL OR e.org_id=$1) AND (e.employee_no ILIKE $2 OR e.name ILIKE $2)
             ORDER BY e.employee_no LIMIT 50",
            org,
            like_contains(&query.employee)
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    };
    let (selected, active_profile, mut history) = if let Some(id) = query.employee_id {
        let person = sqlx::query_as!(
            PayrollProfileEmployee,
            "SELECT e.id,e.employee_no,e.name,o.name AS org_name FROM employees e JOIN organizations o ON o.id=e.org_id
             WHERE e.deleted_at IS NULL AND ($1::uuid IS NULL OR e.org_id=$1) AND e.id=$2",
            org,
            parse_id(&id)?
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(employee_missing)?;
        let active = profiles(&mut tx, person.id, org, &today, can_write, Some(&as_of), 1)
            .await?
            .pop();
        let history =
            profiles(&mut tx, person.id, org, &today, can_write, None, query.page).await?;
        audit_read(&mut tx, &actor, "payroll.profile.read", person.id).await?;
        (Some(person), active, history)
    } else {
        (None, None, vec![])
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next_page = history.len() > PAGE_SIZE;
    history.truncate(PAGE_SIZE);
    Ok(PayrollProfileOverview {
        today,
        as_of,
        employees,
        selected,
        active_profile,
        history,
        can_write,
        has_next_page,
    })
}

// 다음 효력일 전날까지 걸친 모든 월의 확정 급여를 보호한다. 조직이 바뀐 이력도 포함한다.
async fn protect_finalized(tx: &mut Tx, employee: Uuid, effective: &str) -> Result<(), ApiProblem> {
    let finalized = sqlx::query_scalar!(
        "SELECT id FROM payroll_runs WHERE employee_id=$1 AND finalized_at IS NOT NULL
           AND month >= left($2::text,7)
           AND month <= coalesce((SELECT to_char(min(effective_from)-1,'YYYY-MM') FROM payroll_profiles
                WHERE employee_id=$1 AND status='ACTIVE' AND effective_from>$2::text::date),month)
         LIMIT 1",
        employee,
        effective
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if finalized.is_some() {
        return Err(conflict(
            "확정 급여에 영향이 있습니다. 별도 차액 또는 정정으로 처리하세요.",
        ));
    }
    Ok(())
}

async fn transaction(
    pool: &PgPool,
    session: &Actor,
    cmd: &PayrollProfileCommand,
) -> Result<Value, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let (actor, org, _) = authorize(&mut tx, session, true).await?;
    let employee_id = match cmd {
        PayrollProfileCommand::Schedule { employee_id, .. } => parse_id(employee_id)?,
        PayrollProfileCommand::Cancel { profile_id, .. } => sqlx::query_scalar!(
            "SELECT employee_id FROM payroll_profiles WHERE id=$1 AND ($2::uuid IS NULL OR org_id=$2)",
            parse_id(profile_id)?,
            org
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)?,
    };
    let employee = scoped_employee(&mut tx, employee_id, org, true).await?;
    let hash = command::digest(&cmd.hash_input());
    if let Some(prior) =
        command::lookup(&mut tx, actor.actor_id, OPERATION, cmd.request_id()).await?
    {
        if prior.authz_version != actor.authz_version {
            return Err(denied());
        }
        if prior.payload_hash != hash {
            return Err(conflict("요청 ID가 다른 내용에 사용되었습니다."));
        }
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok(prior.result);
    }
    let (saved, fields) = match cmd {
        PayrollProfileCommand::Schedule {
            effective_from,
            monthly_salary,
            evidence_ref,
            reason,
            ..
        } => {
            employee.check_effective_from(effective_from)?;
            protect_finalized(&mut tx, employee.id, effective_from).await?;
            let created = sqlx::query_as!(
                PayrollProfileResult,
                "INSERT INTO payroll_profiles(employee_id,org_id,effective_from,monthly_salary,evidence_ref,reason,source,created_by)
                 VALUES ($1,$2,$3::text::date,$4::text::numeric,$5,$6,'HR',$7) ON CONFLICT DO NOTHING RETURNING id,row_version",
                employee.id,
                employee.org_id,
                effective_from,
                monthly_salary,
                evidence_ref,
                reason,
                actor.actor_id
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이 사원의 같은 효력일에 이미 활성 기본급이 있습니다."))?;
            (
                created,
                vec!["effectiveFrom", "monthlySalary", "evidenceRef", "reason"],
            )
        }
        PayrollProfileCommand::Cancel {
            profile_id,
            row_version,
            reason,
            ..
        } => {
            let locked = sqlx::query!(
                r#"SELECT id,row_version,status::text AS "status!",source::text AS "source!",effective_from
                   FROM payroll_profiles WHERE id=$1 AND employee_id=$2 AND ($3::uuid IS NULL OR org_id=$3) FOR UPDATE"#,
                parse_id(profile_id)?,
                employee.id,
                org
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(missing)?;
            if i64::from(locked.row_version) != *row_version {
                return Err(conflict("기본급 이력이 변경되었습니다. 다시 조회하세요."));
            }
            let (now, today) = db_today(&mut tx).await?;
            let effective = iso_date(locked.effective_from);
            if !can_cancel(true, &locked.status, &locked.source, &effective, &today) {
                return Err(conflict("효력일 전의 활성 예약만 취소할 수 있습니다."));
            }
            protect_finalized(&mut tx, employee.id, &effective).await?;
            let cancelled = sqlx::query_as!(
                PayrollProfileResult,
                "UPDATE payroll_profiles SET status='CANCELLED',row_version=$2,cancelled_at=$3,cancelled_by=$4,cancellation_reason=$5
                 WHERE id=$1 RETURNING id,row_version",
                locked.id,
                version::next(locked.row_version)?,
                now,
                actor.actor_id,
                reason
            )
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            (cancelled, vec!["status", "cancellationReason"])
        }
    };
    let result = json!(saved);
    command::store(
        &mut tx,
        actor.actor_id,
        OPERATION,
        cmd.request_id(),
        &hash,
        actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(&actor, cmd.action(), AuditOutcome::Success);
    event.subject_ids = vec![employee.id.to_string(), saved.id.to_string()];
    event.changed_fields = fields.into_iter().map(str::to_owned).collect();
    audit::write(&mut tx, event).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: PayrollProfileCommand,
) -> Result<Value, ApiProblem> {
    let result = transaction(pool, session, &cmd).await;
    if let Err(error) = &result {
        let outcome = if error.status == StatusCode::FORBIDDEN {
            AuditOutcome::Denied
        } else {
            AuditOutcome::Failed
        };
        audit::write_failure(pool, AuditEvent::new(session, cmd.action(), outcome)).await?;
    }
    result
}

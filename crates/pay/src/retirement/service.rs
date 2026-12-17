use super::{
    dto::{RetirementCheck, RetirementCommand as Command},
    read::items,
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{self, Tx, db_error},
    time::{business_date, iso_date, js_iso_string, server_time},
    validate::parse_id,
    version,
    write::{self, RowLock},
};
use ax_rules::attendance::{AttendanceState, PunchKind, day_bounds, state_after, unix_ms};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use time::Date;
use uuid::Uuid;

const OPERATION: &str = "retirement.change";
fn denied() -> ApiProblem {
    ApiProblem::forbidden("퇴직을 관리할 권한이 없습니다.")
}
pub(super) fn missing() -> ApiProblem {
    ApiProblem::not_found("퇴직 처리 건을 찾을 수 없습니다.")
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "RETIREMENT_CONFLICT")
}

pub(super) async fn authorize(
    tx: &mut Tx,
    session: &Actor,
    lock: RowLock,
) -> Result<Actor, ApiProblem> {
    if session.data_scope != DataScope::All
        || !session.permissions.contains(&Permission::RetirementManage)
    {
        return Err(denied());
    }
    write::reload(tx, session, lock, crate::policy)
        .await?
        .filter(|actor| {
            actor.authz_version == session.authz_version
                && actor.data_scope == DataScope::All
                && write::has(session, actor, Permission::RetirementManage)
        })
        .ok_or_else(denied)
}

struct Employee {
    id: Uuid,
    employee_no: String,
    name: String,
    org_name: String,
    hire_date: Date,
    status: String,
    row_version: i32,
}
async fn lock_employee(tx: &mut Tx, id: Uuid) -> Result<Employee, ApiProblem> {
    sqlx::query_as!(
        Employee,
        "SELECT e.id,e.employee_no,e.name,o.name AS org_name,e.hire_date,e.status,e.row_version
         FROM employees e JOIN organizations o ON o.id=e.org_id
         WHERE e.id=$1 AND e.deleted_at IS NULL FOR UPDATE OF e",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("사원을 찾을 수 없습니다."))
}

struct Case {
    id: Uuid,
    employee_id: Uuid,
    date: Date,
    status: String,
    row_version: i32,
    items: Json<Vec<RetirementCheck>>,
}
struct Change {
    id: Uuid,
    subjects: Vec<Uuid>,
    fields: &'static [&'static str],
}

async fn verify_work(tx: &mut Tx, employee: Uuid, date: Date) -> Result<(), ApiProblem> {
    let day = iso_date(date);
    let month = &day[..7];
    let punch = sqlx::query!(
        "SELECT at,kind FROM attendance_punches WHERE employee_id=$1 ORDER BY at DESC,seq DESC LIMIT 1",
        employee
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if let Some(p) = punch {
        let (_, end) = day_bounds(&day).ok_or_else(ApiProblem::internal)?;
        let kind = PunchKind::parse(&p.kind).ok_or_else(ApiProblem::internal)?;
        if unix_ms(p.at) >= end || state_after(Some(kind)) != AttendanceState::Off {
            return Err(conflict(
                "퇴직일 이후 타각이 있거나 마지막 근무 타각이 끝나지 않았습니다.",
            ));
        }
    }
    let closures = sqlx::query!(
        r#"SELECT days AS "days: Json<Vec<Value>>" FROM day_work_closures WHERE employee_id=$1 AND month>=$2"#,
        employee,
        month
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if closures.iter().flat_map(|c| &c.days.0).any(|d| {
        d["date"].as_str().is_some_and(|s| s > day.as_str())
            && (d["scheduled"] == true
                || d["workedMs"].as_f64().is_some_and(|n| n != 0.)
                || d["leaveMinutes"].as_f64().is_some_and(|n| n != 0.)
                || d["events"].as_array().is_some_and(|v| !v.is_empty()))
    }) {
        return Err(conflict("퇴직일 이후 이미 마감된 근태 내역을 확인하세요."));
    }
    if sqlx::query_scalar!(
        "SELECT id FROM leave_requests WHERE employee_id=$1 AND leave_date>$2 AND status IN ('PENDING','APPROVED') LIMIT 1",
        employee,
        date
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .is_some()
    {
        return Err(conflict("퇴직일 이후의 휴가 신청이나 승인을 먼저 취소하세요."));
    }
    if sqlx::query_scalar!(
        "SELECT employee_id FROM payroll_runs WHERE employee_id=$1 AND month>$2 AND finalized_at IS NOT NULL LIMIT 1",
        employee,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .is_some()
    {
        return Err(conflict("퇴직월 이후 이미 확정된 급여를 확인하세요."));
    }
    Ok(())
}

async fn confirm(tx: &mut Tx, row: &Case, actor: &Actor) -> Result<Change, ApiProblem> {
    let clock = server_time(tx).await?;
    if row.date > business_date(clock) {
        return Err(ApiProblem::invalid(
            "오늘 또는 이전 퇴직일만 확정할 수 있습니다.",
        ));
    }
    if row
        .items
        .iter()
        .any(|i| i.item.required && i.checked_at.is_none())
    {
        return Err(conflict("모든 필수 체크리스트를 완료하세요."));
    }
    let employee = lock_employee(tx, row.employee_id).await?;
    if employee.status == "RETIRED" || row.date < employee.hire_date {
        return Err(conflict("사원의 재직 상태와 입사일을 확인하세요."));
    }
    let accounts = sqlx::query_scalar!(
        "SELECT id FROM app_users WHERE employee_id=$1 ORDER BY id FOR NO KEY UPDATE",
        employee.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if actor.employee_id == Some(employee.id) || accounts.contains(&actor.actor_id) {
        return Err(conflict(
            "퇴직을 확정하는 본인 계정은 비활성화할 수 없습니다.",
        ));
    }
    if sqlx::query_scalar!(
        "SELECT id FROM organizations WHERE manager_employee_id=$1 LIMIT 1",
        employee.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .is_some()
    {
        return Err(conflict("조직 책임자를 먼저 재배정하거나 해제하세요."));
    }
    verify_work(tx, employee.id, row.date).await?;
    ax_org::employees::retire(tx, employee.id, row.date, employee.row_version, clock).await?;
    if !accounts.is_empty() {
        ax_auth::accounts::deactivate_employee_accounts(tx, employee.id, &accounts).await?;
    }
    sqlx::query!(
        "UPDATE retirement_cases SET status='CONFIRMED',row_version=$2,confirmed_by=$3,confirmed_at=$4,
         employee_no=$5,employee_name=$6,org_name=$7 WHERE id=$1",
        row.id,
        version::next(row.row_version)?,
        actor.actor_id,
        clock,
        employee.employee_no,
        employee.name,
        employee.org_name
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut subjects = vec![row.id, employee.id];
    subjects.extend(accounts);
    Ok(Change {
        id: row.id,
        subjects,
        fields: &["status", "retiredOn", "active", "authzVersion"],
    })
}

async fn apply(tx: &mut Tx, actor: &Actor, cmd: &Command) -> Result<Change, ApiProblem> {
    let (case_id, expected) = match cmd {
        Command::CreateItem {
            code,
            title,
            required,
            ..
        } => {
            let id = sqlx::query_scalar!(
                "INSERT INTO retirement_items(code,title,required) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id",
                code,
                title,
                *required
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록된 체크리스트 코드입니다."))?;
            return Ok(Change {
                id,
                subjects: vec![id],
                fields: &["code", "title", "required"],
            });
        }
        Command::CreateCase {
            employee_id,
            date,
            reason,
            ..
        } => {
            let employee = lock_employee(tx, parse_id(employee_id)?).await?;
            if employee.status == "RETIRED" || date < &iso_date(employee.hire_date) {
                return Err(ApiProblem::invalid(
                    "퇴직 대상의 재직 상태와 입사일을 확인하세요.",
                ));
            }
            let checks = items(tx)
                .await?
                .into_iter()
                .map(|item| RetirementCheck {
                    item,
                    checked_by: None,
                    checked_at: None,
                })
                .collect::<Vec<_>>();
            if checks.is_empty() {
                return Err(conflict("퇴직 체크리스트 기준을 먼저 등록하세요."));
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO retirement_cases(employee_id,employee_no,employee_name,org_name,retirement_date,reason,created_by,items)
                 VALUES ($1,$2,$3,$4,$5::text::date,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id",
                employee.id,
                employee.employee_no,
                employee.name,
                employee.org_name,
                date,
                reason,
                actor.actor_id,
                json!(checks)
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록된 퇴직 처리 건이 있습니다."))?;
            return Ok(Change {
                id,
                subjects: vec![id, employee.id],
                fields: &["date", "status"],
            });
        }
        Command::CheckItem {
            case_id,
            row_version,
            ..
        }
        | Command::Confirm {
            case_id,
            row_version,
            ..
        }
        | Command::Cancel {
            case_id,
            row_version,
            ..
        } => (parse_id(case_id)?, *row_version),
    };
    let mut row = sqlx::query_as!(
        Case,
        r#"SELECT id,employee_id,retirement_date AS date,status::text AS "status!",row_version,
                  items AS "items: Json<Vec<RetirementCheck>>" FROM retirement_cases WHERE id=$1 FOR UPDATE"#,
        case_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    version::check(row.row_version, expected)
        .map_err(|_| conflict("퇴직 처리 건이 변경되었습니다. 다시 조회하세요."))?;
    if row.status != "DRAFT" {
        return Err(conflict("진행 중인 퇴직 처리 건만 변경할 수 있습니다."));
    }
    match cmd {
        Command::Confirm { .. } => confirm(tx, &row, actor).await,
        Command::Cancel { .. } => {
            sqlx::query!(
                "UPDATE retirement_cases SET status='CANCELLED',row_version=$2 WHERE id=$1",
                row.id,
                version::next(row.row_version)?
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(Change {
                id: row.id,
                subjects: vec![row.id, row.employee_id],
                fields: &["status"],
            })
        }
        Command::CheckItem {
            item_id, checked, ..
        } => {
            let item = row
                .items
                .0
                .iter_mut()
                .find(|check| check.item.id.to_string() == *item_id)
                .ok_or_else(|| {
                    ApiProblem::invalid("이 퇴직 처리 건의 체크리스트 항목이 아닙니다.")
                })?;
            item.checked_by = checked.then_some(actor.actor_id);
            item.checked_at = if *checked {
                Some(
                    js_iso_string(unix_ms(server_time(tx).await?))
                        .ok_or_else(ApiProblem::internal)?,
                )
            } else {
                None
            };
            let id = item.item.id;
            sqlx::query!(
                "UPDATE retirement_cases SET items=$2,row_version=$3 WHERE id=$1",
                row.id,
                json!(row.items.0),
                version::next(row.row_version)?
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(Change {
                id: row.id,
                subjects: vec![row.id, row.employee_id, id],
                fields: &["items"],
            })
        }
        _ => Err(ApiProblem::invalid("퇴직 처리 명령을 확인하세요.")),
    }
}

async fn transaction(pool: &PgPool, session: &Actor, cmd: &Command) -> Result<Value, ApiProblem> {
    let (action, key) = cmd.action();
    let hash = command::digest(&cmd.hash_input());
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    authorize(&mut tx, session, RowLock::Unlocked).await?;
    let target = if let Command::Confirm { case_id, .. } = cmd {
        sqlx::query_scalar!(
            "SELECT employee_id FROM retirement_cases WHERE id=$1",
            parse_id(case_id)?
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        None
    };
    // 확정은 담당자와 대상자 계정을 한 번에 ID 순으로 잠근다. 나머지는 담당자만 잠근다.
    if let Some(employee) = target {
        sqlx::query_scalar!(
            "SELECT id FROM app_users WHERE id=$1 OR employee_id=$2 ORDER BY id FOR NO KEY UPDATE",
            session.actor_id,
            employee
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    let actor = authorize(&mut tx, session, RowLock::NoKeyUpdate).await?;
    let result =
        if let Some(previous) = command::lookup(&mut tx, actor.actor_id, OPERATION, key).await? {
            if previous.authz_version != actor.authz_version {
                return Err(denied());
            }
            if previous.payload_hash != hash {
                return Err(conflict("요청 ID가 다른 내용에 사용되었습니다."));
            }
            previous.result
        } else {
            let change = apply(&mut tx, &actor, cmd).await?;
            let result = json!({"id":change.id});
            command::store(
                &mut tx,
                actor.actor_id,
                OPERATION,
                key,
                &hash,
                actor.authz_version,
                200,
                &result,
            )
            .await?;
            let mut event = AuditEvent::new(&actor, action, AuditOutcome::Success);
            event.subject_ids = change.subjects.iter().map(Uuid::to_string).collect();
            event.changed_fields = change.fields.iter().map(|s| (*s).to_owned()).collect();
            audit::write(&mut tx, event).await?;
            result
        };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: Command,
) -> Result<Value, ApiProblem> {
    let result = transaction(pool, session, &cmd).await;
    if let Err(problem) = &result {
        let outcome = if problem.status == StatusCode::FORBIDDEN {
            AuditOutcome::Denied
        } else {
            AuditOutcome::Failed
        };
        audit::write_failure(pool, AuditEvent::new(session, cmd.action().0, outcome)).await?;
    }
    result
}

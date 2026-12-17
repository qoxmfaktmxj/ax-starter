use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    lock,
    validate::parse_id,
    version, write,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use super::dto::{
    MaintenanceCommand, MaintenanceCreate as Create, MaintenanceInput,
    MaintenanceTransition as Transition,
};

pub(super) fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("이 조직의 설비보전 업무를 이용할 수 없습니다.")
}

fn invalid(message: &str) -> ApiProblem {
    ApiProblem::new(
        StatusCode::BAD_REQUEST,
        "INVALID_MAINTENANCE_INPUT",
        message,
    )
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "MAINTENANCE_CONFLICT")
}

pub(super) fn scope(session: &Actor, current: &Actor) -> Result<bool, ApiProblem> {
    write::require_grant(session, current, Permission::MaintenanceManage)?;
    match (session.data_scope, current.data_scope) {
        (DataScope::All, DataScope::All) => Ok(true),
        (DataScope::Org, DataScope::Org) if current.org_id.is_some() => Ok(false),
        _ => Err(forbidden()),
    }
}

async fn lock_organization(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    raw: &str,
) -> Result<(Uuid, bool), ApiProblem> {
    let all = scope(session, current)?;
    if !all && current.org_id.map(|id| id.to_string()).as_deref() != Some(raw) {
        return Err(forbidden());
    }
    let id = sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", parse_id(raw)?)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(forbidden)?;
    // TS의 advisory lock 키는 요청에 전달된 UUID 원문을 쓴다.
    lock::xact_text(tx, &format!("maintenance:{raw}")).await?;
    Ok((id, all))
}

pub(super) async fn execute(
    pool: &PgPool,
    session: &Actor,
    cmd: MaintenanceCommand,
) -> Result<Value, ApiProblem> {
    let action = cmd.name();
    let operation = format!("maintenance.{action}");
    let payload = cmd.hash_input();
    let op = operation.as_str();
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        op,
        &[],
        |mut tx, actor| async move {
            let (org, all) = match lock_organization(&mut tx, session, &actor, &cmd.org_id).await {
                Ok(access) => access,
                Err(e) => return (tx, Err(e)),
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                op,
                &cmd.request_id,
                &payload,
                &[action],
                |mut tx| async move {
                    let result = match &cmd.input {
                        MaintenanceInput::Create(input) => {
                            create(&mut tx, org, all, actor_id, input).await
                        }
                        MaintenanceInput::Transition {
                            ticket_id,
                            row_version,
                            action: change,
                        } => {
                            transition(
                                &mut tx,
                                org,
                                actor_id,
                                ticket_id,
                                *row_version,
                                change,
                                action,
                            )
                            .await
                        }
                    };
                    (tx, result.map(|id| json!({"id":id})))
                },
            )
            .await
        },
    )
    .await
}

async fn equipment(tx: &mut Tx, org: Uuid, id: &str) -> Result<Uuid, ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM maintenance_equipment WHERE org_id=$1 AND id=$2",
        org,
        parse_id(id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("같은 조직에 등록된 설비를 선택하세요."))
}

// UTC 자정에 달력 일수를 더한다. 10000년 이후는 원본의 ISO 날짜 범위를 벗어난다.
async fn next_date(tx: &mut Tx, date: &str, interval: i32) -> Result<String, ApiProblem> {
    let next = sqlx::query_scalar!(
        r#"SELECT ($1::text::date+$2::int)::text AS "next!""#,
        date,
        interval
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if next.len() != 10 {
        return Err(invalid("예방보전 예정일 범위를 확인하세요."));
    }
    Ok(next)
}

async fn asset(tx: &mut Tx, all: bool, id: &str) -> Result<Uuid, ApiProblem> {
    if !all {
        return Err(forbidden());
    }
    let asset = sqlx::query_scalar!(
        "SELECT id FROM fixed_assets WHERE id=$1 FOR SHARE",
        parse_id(id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("등록된 고정자산을 선택하세요."))?;
    let disposal = sqlx::query_scalar!(
        "SELECT asset_id FROM asset_disposals WHERE asset_id=$1",
        asset
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if disposal.is_some() {
        return Err(invalid("이미 처분한 자산입니다."));
    }
    Ok(asset)
}

async fn log(
    tx: &mut Tx,
    ticket: Uuid,
    actor: Uuid,
    event: &str,
    note: &str,
    minutes: i32,
) -> Result<(), ApiProblem> {
    sqlx::query!(
        "INSERT INTO maintenance_logs (ticket_id,actor_id,event,note,minutes) VALUES ($1,$2,$3,$4,$5)",
        ticket,
        actor,
        event,
        note,
        minutes
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

async fn create(
    tx: &mut Tx,
    org: Uuid,
    all: bool,
    actor: Uuid,
    input: &Create,
) -> Result<Uuid, ApiProblem> {
    match input {
        Create::Equipment {
            code,
            name,
            location,
            asset_id,
        } => {
            let linked = match asset_id {
                Some(id) => Some(asset(tx, all, id).await?),
                None => None,
            };
            sqlx::query_scalar!(
                "INSERT INTO maintenance_equipment (org_id,code,name,location,asset_id)
                 VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                name,
                location,
                linked
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록한 설비 코드 또는 고정자산입니다."))
        }
        Create::Plan {
            code,
            equipment_id,
            title,
            due_date,
            interval_days,
        } => {
            let equipment_id = equipment(tx, org, equipment_id).await?;
            next_date(tx, due_date, *interval_days).await?;
            sqlx::query_scalar!(
                "INSERT INTO maintenance_plans (org_id,code,equipment_id,title,due_date,interval_days)
                 VALUES ($1,$2,$3,$4,$5::text::date,$6) ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                equipment_id,
                title,
                due_date,
                *interval_days
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록한 예방보전 계획 코드입니다."))
        }
        Create::Schedule { plan_id, due_date } => {
            let plan = sqlx::query!(
                r#"SELECT id,code,equipment_id,title,due_date::text AS "due_date!" FROM maintenance_plans
                   WHERE org_id=$1 AND id=$2"#,
                org,
                parse_id(plan_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| invalid("같은 조직의 예방보전 계획을 선택하세요."))?;
            if &plan.due_date != due_date {
                return Err(conflict(
                    "예방보전 예정일이 변경되었습니다. 다시 조회하세요.",
                ));
            }
            let code = format!("PM-{}-{}", plan.code, plan.due_date);
            let id = sqlx::query_scalar!(
                "INSERT INTO maintenance_tickets (org_id,code,equipment_id,plan_id,due_date,title,description,requester,source)
                 VALUES ($1,$2,$3,$4,$5::text::date,$6,'','','PREVENTIVE') ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                plan.equipment_id,
                plan.id,
                plan.due_date,
                plan.title
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 작업을 생성한 예방보전 예정일입니다."))?;
            log(tx, id, actor, "schedule", "", 0).await?;
            Ok(id)
        }
        Create::Request {
            code,
            equipment_id,
            source,
            requester,
            title,
            description,
        } => {
            if code.to_uppercase().starts_with("PM-") {
                return Err(invalid(
                    "서비스 접수 코드에는 PM- 접두사를 사용할 수 없습니다.",
                ));
            }
            let equipment_id = equipment(tx, org, equipment_id).await?;
            let id = sqlx::query_scalar!(
                "INSERT INTO maintenance_tickets (org_id,code,equipment_id,source,requester,title,description)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id",
                org,
                code,
                equipment_id,
                source,
                requester,
                title,
                description
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("이미 등록한 서비스 접수 코드입니다."))?;
            log(tx, id, actor, "request", "", 0).await?;
            Ok(id)
        }
    }
}

async fn close(
    tx: &mut Tx,
    org: Uuid,
    ticket: Uuid,
    plan: Option<Uuid>,
    date: Option<&str>,
) -> Result<(), ApiProblem> {
    let work = sqlx::query_scalar!(
        "SELECT id FROM maintenance_logs WHERE ticket_id=$1 AND event='log' LIMIT 1",
        ticket
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if work.is_none() {
        return Err(conflict("작업 실적을 등록한 후 종료하세요."));
    }
    if let (Some(id), Some(date)) = (plan, date) {
        let interval = sqlx::query_scalar!(
            "SELECT interval_days FROM maintenance_plans WHERE id=$1",
            id
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        let next = next_date(tx, date, interval).await?;
        let advanced = sqlx::query!(
            "UPDATE maintenance_plans SET due_date=$2::text::date
             WHERE id=$1 AND org_id=$3 AND due_date=$4::text::date",
            id,
            next,
            org,
            date
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if advanced.rows_affected() != 1 {
            return Err(conflict(
                "예방보전 예정일이 변경되었습니다. 다시 조회하세요.",
            ));
        }
    }
    Ok(())
}

async fn transition(
    tx: &mut Tx,
    org: Uuid,
    actor: Uuid,
    ticket_id: &str,
    expected: i64,
    input: &Transition,
    event: &str,
) -> Result<Uuid, ApiProblem> {
    // 조직 잠금 키의 UUID 표기가 달라도 같은 작업의 상태 전이는 직렬화한다.
    let ticket = sqlx::query!(
        "SELECT id,status,row_version,plan_id,due_date::text AS due_date FROM maintenance_tickets
         WHERE org_id=$1 AND id=$2 FOR UPDATE",
        org,
        parse_id(ticket_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| invalid("같은 조직에 접수된 작업을 선택하세요."))?;
    let stale = || conflict("작업 상태가 변경되었습니다. 다시 조회하세요.");
    version::check(ticket.row_version, expected).map_err(|_| stale())?;
    let mut assignee = None;
    let mut note = String::new();
    let mut minutes = 0;
    let status = match input {
        Transition::Assign { assignee_id } => {
            if !matches!(ticket.status.as_str(), "OPEN" | "ASSIGNED") {
                return Err(conflict("접수 또는 배정 상태인 작업을 선택하세요."));
            }
            let person = sqlx::query!(
                "SELECT id,name FROM employees WHERE org_id=$1 AND id=$2 AND status='ACTIVE' AND deleted_at IS NULL FOR SHARE",
                org,
                parse_id(assignee_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| invalid("같은 조직에서 근무 중인 담당자를 선택하세요."))?;
            assignee = Some(person.id);
            note = person.name;
            "ASSIGNED"
        }
        Transition::Start => {
            if ticket.status != "ASSIGNED" {
                return Err(conflict("담당자에게 배정된 작업을 시작할 수 있습니다."));
            }
            "IN_PROGRESS"
        }
        Transition::Log { .. } | Transition::Close { .. } if ticket.status != "IN_PROGRESS" => {
            return Err(conflict("진행 중인 작업을 선택하세요."));
        }
        Transition::Log {
            note: value,
            minutes: duration,
        } => {
            note = value.clone();
            minutes = *duration;
            "IN_PROGRESS"
        }
        Transition::Close { note: value } => {
            close(
                tx,
                org,
                ticket.id,
                ticket.plan_id,
                ticket.due_date.as_deref(),
            )
            .await?;
            note = value.clone();
            "CLOSED"
        }
    };
    let updated = sqlx::query!(
        "UPDATE maintenance_tickets SET row_version=$2,status=$3,assignee_id=coalesce($4,assignee_id)
         WHERE id=$1 AND org_id=$5 AND row_version=$6 AND status=$7",
        ticket.id,
        version::next(ticket.row_version)?,
        status,
        assignee,
        org,
        ticket.row_version,
        ticket.status
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if updated.rows_affected() != 1 {
        return Err(stale());
    }
    log(tx, ticket.id, actor, event, &note, minutes).await?;
    Ok(ticket.id)
}

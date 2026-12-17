//! TS packages/server/leave/promotion.ts. 대상 확인과 잠금은 멱등 결과 조회보다 먼저 한다.
use super::{
    denied,
    dto::{LeavePromotionCommand as Command, LeavePromotionUsage},
    read::usage,
    rights,
};
use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    time::{Clock, business_date, iso_date},
    validate::parse_id,
    write,
};
use ax_rules::{
    attendance::{format_instant, unix_ms},
    leave_promotion as rules,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn missing() -> ApiProblem {
    ApiProblem::not_found("사용촉진 대상 연차를 찾을 수 없습니다.")
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "LEAVE_PROMOTION_CONFLICT")
}

struct Lot {
    id: Uuid,
    employee_id: Uuid,
    org_id: Uuid,
    kind: String,
    valid_from: String,
    valid_through: String,
    minutes: i32,
    manual_offset_minutes: i32,
}
enum Target {
    Notice { id: Uuid, employee_id: Uuid },
    Entitlement(Lot),
}

async fn target(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    cmd: &Command,
) -> Result<Target, ApiProblem> {
    let access = rights(session, actor)?;
    let (managing, entitlement_id) = match cmd {
        Command::Acknowledge { notice_id, .. } => {
            if !access.can_self {
                return Err(denied());
            }
            let row = sqlx::query!(
                "SELECT n.id,c.employee_id FROM leave_promotion_notices n
                 JOIN leave_promotion_cases c ON c.entitlement_id=n.entitlement_id
                 WHERE n.id=$1 AND c.employee_id=$2",
                parse_id(notice_id)?,
                actor.employee_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(missing)?;
            return Ok(Target::Notice {
                id: row.id,
                employee_id: row.employee_id,
            });
        }
        Command::IssueFirst { entitlement_id, .. }
        | Command::IssueSecond { entitlement_id, .. } => (true, entitlement_id),
        Command::SubmitPlan { entitlement_id, .. } => (false, entitlement_id),
    };
    if (managing && !access.manage) || (!managing && !access.can_self) {
        return Err(denied());
    }
    let lot = sqlx::query_as!(
        Lot,
        r#"SELECT t.id,t.employee_id,e.org_id,t.kind,t.valid_from::text AS "valid_from!",
            t.valid_through::text AS "valid_through!",t.minutes,t.manual_offset_minutes
           FROM leave_statutory_entitlements t JOIN employees e ON e.id=t.employee_id
           WHERE t.id=$1 AND e.deleted_at IS NULL FOR NO KEY UPDATE OF t"#,
        parse_id(entitlement_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    if managing {
        if !access.all && Some(lot.org_id) != actor.org_id {
            return Err(missing());
        }
        if Some(lot.employee_id) == actor.employee_id {
            return Err(denied());
        }
    } else if Some(lot.employee_id) != actor.employee_id {
        return Err(missing());
    }
    Ok(Target::Entitlement(lot))
}

pub async fn change(
    pool: &PgPool,
    session: &Actor,
    body: &Value,
    clock: Clock,
) -> Result<Value, ApiProblem> {
    let mut cmd = Command::parse(body)?;
    // 사용일 정렬은 저장할 때만 한다. 해시는 입력의 배열 순서를 보존한다.
    let payload = cmd.hash_input();
    let (operation, request_id, fields) = cmd.metadata();
    let request_id = request_id.to_owned();
    write::authorized_write(
        pool,
        session,
        policy,
        operation,
        &[],
        |mut tx, actor| async move {
            let target = match target(&mut tx, session, &actor, &cmd).await {
                Ok(t) => t,
                Err(error) => return (tx, Err(error)),
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                operation,
                &request_id,
                &payload,
                fields,
                |mut tx| async move {
                    let result = match target {
                        Target::Notice { id, employee_id } => {
                            acknowledge(&mut tx, id, employee_id, actor_id).await
                        }
                        Target::Entitlement(lot) => {
                            apply(&mut tx, &lot, actor_id, &mut cmd, clock).await
                        }
                    };
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn mark_read(
    tx: &mut Tx,
    notice_id: Uuid,
    employee_id: Uuid,
    actor_id: Uuid,
) -> Result<(), ApiProblem> {
    sqlx::query!(
        "INSERT INTO leave_promotion_reads(notice_id,employee_id,read_by)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        notice_id,
        employee_id,
        actor_id
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

async fn acknowledge(
    tx: &mut Tx,
    id: Uuid,
    employee_id: Uuid,
    actor_id: Uuid,
) -> Result<Value, ApiProblem> {
    mark_read(tx, id, employee_id, actor_id).await?;
    let at = sqlx::query_scalar!(
        "SELECT read_at FROM leave_promotion_reads WHERE notice_id=$1",
        id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id,"readAt":format_instant(unix_ms(at))}))
}

fn check_dates(
    entries: &mut [LeavePromotionUsage],
    from: &str,
    to: &str,
) -> Result<i32, ApiProblem> {
    if entries
        .iter()
        .any(|e| e.date.as_str() < from || e.date.as_str() > to)
    {
        return Err(ApiProblem::invalid(
            "사용일은 오늘부터 연차 사용 기한 사이에서 선택하세요.",
        ));
    }
    entries.sort_by(|a, b| a.date.cmp(&b.date));
    Ok(entries.iter().map(|e| e.minutes).sum())
}

struct Current {
    first_id: Uuid,
    due: String,
    version: i32,
    submitted_on: Option<String>,
    plan: Option<rules::PlanState>,
}

async fn lock_case(tx: &mut Tx, id: Uuid, expected: i64) -> Result<Current, ApiProblem> {
    let version = sqlx::query_scalar!(
        "SELECT row_version FROM leave_promotion_cases WHERE entitlement_id=$1 FOR UPDATE",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let first=sqlx::query!(
        r#"SELECT id,plan_due_on::text AS "due!",
                EXISTS(SELECT 1 FROM leave_promotion_notices WHERE entitlement_id=$1 AND step='SECOND') AS "second!"
           FROM leave_promotion_notices WHERE entitlement_id=$1 AND step='FIRST'"#,id)
        .fetch_optional(&mut **tx).await.map_err(|e|db_error(&e))?;
    let (Some(version), Some(first)) = (version, first) else {
        return Err(conflict(
            "1차 사용촉진을 받은 연차에서만 처리할 수 있습니다.",
        ));
    };
    if i64::from(version) != expected {
        return Err(ApiProblem::conflict(
            "사용촉진 진행 상태가 변경되었습니다. 다시 조회하세요.",
            "VERSION_CONFLICT",
        ));
    }
    if first.second {
        return Err(conflict("이미 사용시기를 지정해 통보했습니다."));
    }
    let plan=sqlx::query!(
        "SELECT submitted_on,on_time,minutes,remaining_minutes FROM leave_promotion_plans WHERE entitlement_id=$1",id)
        .fetch_optional(&mut **tx).await.map_err(|e|db_error(&e))?;
    Ok(Current {
        first_id: first.id,
        due: first.due,
        version,
        submitted_on: plan.as_ref().map(|p| iso_date(p.submitted_on)),
        plan: plan.map(|p| rules::PlanState {
            on_time: p.on_time,
            minutes: p.minutes,
            remaining_minutes: p.remaining_minutes,
        }),
    })
}

async fn apply(
    tx: &mut Tx,
    lot: &Lot,
    actor_id: Uuid,
    cmd: &mut Command,
    clock: Clock,
) -> Result<Value, ApiProblem> {
    let day = iso_date(business_date(clock.now(tx).await?));
    if day < lot.valid_from || day > lot.valid_through {
        return Err(conflict("사용 기간 중인 연차에서만 처리할 수 있습니다."));
    }
    let schedule = rules::schedule(&lot.kind, &lot.valid_from, &lot.valid_through);
    let amount = usage(tx, &[lot.id])
        .await?
        .remove(&lot.id)
        .unwrap_or_default();
    let remaining = rules::remaining_minutes(
        lot.minutes,
        lot.manual_offset_minutes,
        amount.used,
        amount.pending,
    );
    let version = match cmd {
        Command::IssueFirst { outside_reason, .. } => {
            let in_window = schedule.first_start <= day && day <= schedule.first_end;
            if !in_window && outside_reason.is_none() {
                return Err(ApiProblem::invalid(
                    "법정 1차 촉구 기간 밖입니다. 발송 사유를 입력하세요.",
                ));
            }
            if remaining <= 0 {
                return Err(conflict("미사용 연차가 없어 촉구할 수 없습니다."));
            }
            let opened = sqlx::query!(
                "INSERT INTO leave_promotion_cases(entitlement_id,employee_id,org_id)
                 VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
                lot.id,
                lot.employee_id,
                lot.org_id
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            if opened.rows_affected() == 0 {
                return Err(conflict("이미 1차 사용촉진을 발송했습니다."));
            }
            let reason = if in_window {
                None
            } else {
                outside_reason.as_deref()
            };
            let id=sqlx::query_scalar!(
                "INSERT INTO leave_promotion_notices
                 (entitlement_id,step,issued_on,window_start,window_end,plan_due_on,remaining_minutes,in_window,outside_reason,issued_by)
                 VALUES ($1,'FIRST',$2::text::date,$3::text::date,$4::text::date,$5::text::date,$6,$7,$8,$9) RETURNING id",
                lot.id,day,schedule.first_start,schedule.first_end,rules::plan_due_on(&day),remaining,in_window,reason,actor_id)
                .fetch_one(&mut **tx).await.map_err(|e|db_error(&e))?;
            return Ok(json!({"id":id,"rowVersion":1}));
        }
        Command::SubmitPlan {
            row_version,
            entries,
            ..
        } => {
            let current = lock_case(tx, lot.id, *row_version).await?;
            if current.plan.is_some() {
                return Err(conflict("이미 사용 계획을 제출했습니다."));
            }
            let minutes = check_dates(entries, &day, &lot.valid_through)?;
            if minutes > remaining {
                return Err(ApiProblem::invalid(
                    "남은 연차보다 많은 시간을 계획할 수 없습니다.",
                ));
            }
            sqlx::query!(
                "INSERT INTO leave_promotion_plans
                 (entitlement_id,notice_id,entries,minutes,remaining_minutes,submitted_on,on_time,submitted_by)
                 VALUES ($1,$2,$3,$4,$5,$6::text::date,$7,$8)",
                 lot.id,current.first_id,json!(entries),minutes,remaining,day,day<=current.due,actor_id)
                .execute(&mut **tx).await.map_err(|e|db_error(&e))?;
            mark_read(tx, current.first_id, lot.employee_id, actor_id).await?;
            current.version
        }
        Command::IssueSecond {
            row_version,
            designations,
            outside_reason,
            ..
        } => {
            let current = lock_case(tx, lot.id, *row_version).await?;
            let start = rules::second_window_start(&current.due, current.submitted_on.as_deref());
            let in_window = start <= day && day <= schedule.second_deadline;
            if !in_window && outside_reason.is_none() {
                return Err(ApiProblem::invalid(
                    "법정 2차 지정 기간 밖입니다. 발송 사유를 입력하세요.",
                ));
            }
            if remaining <= 0 {
                return Err(conflict("미사용 연차가 없어 지정할 수 없습니다."));
            }
            let required = rules::second_required_minutes(remaining, current.plan);
            if required == 0 {
                return Err(conflict("제출한 사용 계획이 남은 연차를 모두 포함합니다."));
            }
            let minutes = check_dates(designations, &day, &lot.valid_through)?;
            if minutes < required || minutes > remaining {
                return Err(ApiProblem::invalid(
                    "지정 시간은 계획하지 않은 잔여 이상, 남은 연차 이하로 입력하세요.",
                ));
            }
            let reason = if in_window {
                None
            } else {
                outside_reason.as_deref()
            };
            sqlx::query!(
                "INSERT INTO leave_promotion_notices
                 (entitlement_id,step,issued_on,window_start,window_end,remaining_minutes,required_minutes,designations,in_window,outside_reason,issued_by)
                 VALUES ($1,'SECOND',$2::text::date,$3::text::date,$4::text::date,$5,$6,$7,$8,$9,$10)",
                 lot.id,day,start,schedule.second_deadline,remaining,required,json!(designations),in_window,reason,actor_id)
                .execute(&mut **tx).await.map_err(|e|db_error(&e))?;
            current.version
        }
        Command::Acknowledge { .. } => return Err(ApiProblem::internal()),
    };
    let row_version = ax_kernel::version::next(version)?;
    sqlx::query!(
        "UPDATE leave_promotion_cases SET row_version=$2 WHERE entitlement_id=$1",
        lot.id,
        row_version
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":lot.id,"rowVersion":row_version}))
}

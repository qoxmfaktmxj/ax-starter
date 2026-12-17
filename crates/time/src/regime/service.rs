//! 근로시간제 배정과 정산. TS `packages/server/attendance/regimes.ts`.

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    time::db_today,
    validate::parse_id,
    write,
};
use ax_rules::{
    attendance::{format_instant, unix_ms},
    day_work::shift_day,
    work_regimes as rules,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{
    dto::{AssignCommand, CloseCommand, WorkRegimeRow, WorkRegimeWorkspace},
    facts::read_work_regime_facts,
};
use crate::{leave::settlement::get_settlement_leaves, policy, validation::check_date};

const ASSIGN: &str = "attendance.regime.assign";
const CLOSE: &str = "attendance.regime.close";

fn denied() -> ApiProblem {
    ApiProblem::forbidden("근로시간제 조회 또는 관리 권한을 확인하세요.")
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("사원 또는 근로시간제 배정을 찾을 수 없습니다.")
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "CONFLICT")
}

struct Person {
    id: Uuid,
    org_id: Uuid,
    name: String,
    employee_no: String,
    hire_date: String,
    retired_on: Option<String>,
}

struct Subject {
    person: Person,
    is_self: bool,
    can_manage: bool,
    all: bool,
}

struct Assignment {
    id: Uuid,
    org_id: Uuid,
    start: String,
    end: String,
    assignment: Value,
}

// 본인은 연결된 사원으로 조회할 수 있다. 사번 조회는 전사 관리자나 재직 중인 부서 관리자만 가능하다.
async fn subject(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    employee_no: Option<&str>,
    writing: bool,
) -> Result<Subject, ApiProblem> {
    let linked = match (actor.employee_id, actor.org_id) {
        (Some(id), Some(org_id)) => sqlx::query_scalar!(
            "SELECT status FROM employees WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
            id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?,
        _ => None,
    };
    let manager = write::has(session, actor, Permission::AttendanceTeam);
    let all = manager && actor.data_scope == DataScope::All && session.data_scope == DataScope::All;
    let can_manage = all
        || (manager && actor.data_scope == DataScope::Org && linked.as_deref() == Some("ACTIVE"));
    let can_self = write::has(session, actor, Permission::AttendanceSelf) && linked.is_some();
    if (employee_no.is_none() && !can_self) || (employee_no.is_some() && !can_manage) {
        return Err(denied());
    }
    let only_org = if all { None } else { actor.org_id };
    let person = if writing {
        sqlx::query_as!(
            Person,
            r#"SELECT id, org_id, name, employee_no, hire_date::text AS "hire_date!", retired_on::text AS retired_on
               FROM employees WHERE deleted_at IS NULL AND employee_no = $1
               AND ($2::uuid IS NULL OR org_id = $2) FOR UPDATE"#,
            employee_no, only_org
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Person,
            r#"SELECT id, org_id, name, employee_no, hire_date::text AS "hire_date!", retired_on::text AS retired_on
               FROM employees WHERE deleted_at IS NULL
               AND CASE WHEN $1::text IS NULL THEN id = $2
                        ELSE employee_no = $1 AND ($3::uuid IS NULL OR org_id = $3) END"#,
            employee_no, actor.employee_id, only_org
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let is_self = Some(person.id) == actor.employee_id;
    if writing && is_self {
        return Err(denied());
    }
    Ok(Subject {
        person,
        is_self,
        can_manage,
        all,
    })
}

async fn review_period(
    tx: &mut Tx,
    target: &Subject,
    row: &Assignment,
    now: OffsetDateTime,
    today: &str,
) -> Result<Value, ApiProblem> {
    let can_manage = target.can_manage && !target.is_self;
    if let Some(mut snapshot) = sqlx::query_scalar!(
        "SELECT snapshot FROM work_regime_settlements WHERE assignment_id = $1",
        row.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    {
        let record = snapshot.as_object_mut().ok_or_else(ApiProblem::internal)?;
        if !can_manage || record.get("reviewResolution").is_some_and(Value::is_null) {
            record.shift_remove("reviewResolution");
        }
        for key in ["reviewableIssueCodes", "blockingIssueCodes"] {
            if record.get(key).is_none_or(Value::is_null) {
                record.insert(key.to_owned(), json!([]));
            }
        }
        record.insert("canCloseWithReview".to_owned(), Value::Bool(false));
        return Ok(snapshot);
    }

    let person = &target.person;
    let from = row.start.as_str().max(person.hire_date.as_str());
    let departure = sqlx::query_scalar!(
        r#"SELECT effective_date::text AS "day!" FROM hr_appointments
           WHERE employee_id = $1 AND effective_date >= $2::text::date
             AND before_assignment->>'orgId' = $3 AND after_assignment->>'orgId' <> $3
           ORDER BY effective_date LIMIT 1"#,
        person.id,
        row.start,
        row.org_id.to_string()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let boundary = departure
        .as_deref()
        .filter(|date| *date <= row.end.as_str());
    let changed = boundary.is_some() || (departure.is_none() && person.org_id != row.org_id);
    let mut through = row.end.clone();
    if let Some(last) = &person.retired_on {
        through = through.min(last.clone());
    }
    if let Some(day) = boundary {
        through = through.min(shift_day(day, -1));
    }
    let to = through.as_str();
    let eligible = from <= to;
    let facts = if eligible {
        read_work_regime_facts(tx, person.id, row.org_id, &row.assignment, from, to, now).await?
    } else {
        Vec::new()
    };
    let options = rules::Options {
        as_of: today.to_owned(),
        effective_from: Some(from.to_owned()),
        effective_to: Some(to.to_owned()),
        changed_during_period: changed,
        verified_change_boundary: boundary.is_some(),
    };
    let assignment =
        rules::Assignment::deserialize(&row.assignment).map_err(|_| ApiProblem::internal())?;
    let inputs = facts
        .iter()
        .map(rules::Fact::deserialize)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| ApiProblem::internal())?;
    let settlement = rules::calculate_work_regime_settlement(&assignment, &inputs, &options);
    let mut calculated = serde_json::to_value(&settlement).map_err(|_| ApiProblem::internal())?;
    // TS는 조회한 jsonb 원문의 키 순서로 배정을 해시하고, 이후 응답 전용 필드를 더한다.
    let version = command::digest(&json!({
        "id": row.id, "assignment": row.assignment, "from": from, "to": to,
        "facts": facts, "calculated": calculated,
    }));
    let may_close = can_manage && eligible && to < today;
    let can_close = may_close && calculated["status"] == "READY_FOR_REVIEW";
    let with_review = may_close && rules::can_review_work_regime_facts(&settlement);
    let record = calculated
        .as_object_mut()
        .ok_or_else(ApiProblem::internal)?;
    record.insert("assignmentId".to_owned(), json!(row.id));
    record.insert("from".to_owned(), Value::from(from));
    record.insert("to".to_owned(), Value::from(to));
    record.insert("facts".to_owned(), Value::Array(facts));
    record.insert("version".to_owned(), Value::String(version));
    record.insert("closedAt".to_owned(), Value::Null);
    record.insert("canClose".to_owned(), Value::Bool(can_close));
    record.insert("canCloseWithReview".to_owned(), Value::Bool(with_review));
    Ok(calculated)
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    employee_no: Option<&str>,
    date: Option<&str>,
) -> Result<WorkRegimeWorkspace, ApiProblem> {
    let mut invalid = employee_no.is_some_and(|s| !(1..=20).contains(&s.chars().count()));
    if let Some(date) = date {
        check_date(date, |_| invalid = true);
    }
    if invalid {
        return Err(ApiProblem::invalid("사번과 기준일을 확인하세요."));
    }
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let target = subject(&mut tx, session, &actor, employee_no, false).await?;
    let (now, today) = db_today(&mut tx).await?;
    let chosen = date.unwrap_or(&today);
    let person = &target.person;
    let only_org = (!target.is_self && !target.all).then_some(person.org_id);
    let rows = sqlx::query_as!(
        Assignment,
        r#"SELECT id, org_id, starts_on::text AS "start!", ends_on::text AS "end!", assignment
           FROM work_regime_assignments WHERE employee_id = $1 AND ($2::uuid IS NULL OR org_id = $2)
           ORDER BY starts_on DESC, id DESC"#,
        person.id,
        only_org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let review = match rows
        .iter()
        .find(|r| r.start.as_str() <= chosen && chosen <= r.end.as_str())
    {
        Some(row) => review_period(&mut tx, &target, row, now, &today).await?,
        None => Value::Null,
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    let assignments = rows
        .into_iter()
        .map(|r| WorkRegimeRow {
            id: r.id,
            assignment: r.assignment,
        })
        .collect();
    Ok(WorkRegimeWorkspace {
        employee_no: target.person.employee_no,
        name: target.person.name,
        today,
        can_manage: target.can_manage,
        is_self: target.is_self,
        assignments,
        review,
    })
}

pub(super) async fn assign(
    pool: &PgPool,
    session: &Actor,
    cmd: AssignCommand,
) -> Result<Value, ApiProblem> {
    let payload = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        ASSIGN,
        &[],
        |mut tx, actor| async move {
            let target = match subject(&mut tx, session, &actor, Some(&cmd.employee_no), true).await
            {
                Ok(target) => target,
                Err(problem) => return (tx, Err(problem)),
            };
            let actor_id = actor.actor_id;
            let assignment = &cmd.assignment;
            command::run(
                tx,
                &actor,
                ASSIGN,
                &cmd.request_id,
                &payload,
                &["employeeId", "orgId", "assignment"],
                |mut tx| async move {
                    let result =
                        save_assignment(&mut tx, actor_id, &target.person, assignment).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save_assignment(
    tx: &mut Tx,
    actor_id: Uuid,
    person: &Person,
    assignment: &Value,
) -> Result<Value, ApiProblem> {
    let input = rules::Assignment::deserialize(assignment).map_err(|_| ApiProblem::internal())?;
    if let Some(issue) = rules::validate_work_regime(&input).first() {
        return Err(ApiProblem::invalid(&issue.message));
    }
    let from = input.from.as_str();
    let to = input.to.as_str();
    if from < person.hire_date.as_str()
        || person.retired_on.as_deref().is_some_and(|last| to > last)
    {
        return Err(ApiProblem::invalid(
            "배정 기간은 사원의 재직 기간에 포함되어야 합니다.",
        ));
    }
    let entry = sqlx::query_scalar!(
        r#"SELECT effective_date::text AS "day!" FROM hr_appointments
           WHERE employee_id = $1 AND after_assignment->>'orgId' = $2 AND before_assignment->>'orgId' <> $2
           ORDER BY effective_date DESC LIMIT 1"#,
        person.id, person.org_id.to_string()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if entry.as_deref().is_some_and(|start| from < start) {
        return Err(ApiProblem::invalid(
            "현재 소속으로 이동한 날 이후에 배정하세요.",
        ));
    }
    let closed = sqlx::query_scalar!(
        "SELECT month FROM day_work_closures WHERE employee_id = $1 AND month BETWEEN $2 AND $3 LIMIT 1",
        person.id, from.get(..7).ok_or_else(ApiProblem::internal)?, to.get(..7).ok_or_else(ApiProblem::internal)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if closed.is_some() {
        return Err(conflict("이미 월 마감한 근태가 포함되어 있습니다."));
    }
    let overlap = sqlx::query_scalar!(
        "SELECT id FROM work_regime_assignments
         WHERE employee_id = $1 AND starts_on <= $2::text::date AND ends_on >= $3::text::date LIMIT 1",
        person.id, to, from
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let standard = sqlx::query_scalar!(
        "SELECT id FROM day_work_plans
         WHERE employee_id = $1 AND org_id = $2 AND start_date <= $3::text::date AND end_date >= $4::text::date LIMIT 1",
        person.id, person.org_id, to, from
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if overlap.is_some() || standard.is_some() {
        return Err(conflict(
            "이미 배정된 근무표 또는 근로시간제와 기간이 겹칩니다.",
        ));
    }
    if !get_settlement_leaves(tx, person.id, person.org_id, from, to)
        .await?
        .is_empty()
    {
        return Err(conflict(
            "승인되었거나 처리 대기 중인 휴가가 있는 기간에는 근로시간제를 새로 배정할 수 없습니다.",
        ));
    }
    let id = sqlx::query_scalar!(
        "INSERT INTO work_regime_assignments (employee_id, org_id, starts_on, ends_on, assignment, assigned_by)
         VALUES ($1, $2, $3::text::date, $4::text::date, $5, $6) RETURNING id",
        person.id, person.org_id, from, to, assignment, actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({ "id": id }))
}

// 재전송 시에도 현재 관리 범위에 있는 사원과 배정인지 확인한다.
async fn settlement_target(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    cmd: &CloseCommand,
) -> Result<(Subject, Assignment), ApiProblem> {
    let target = subject(tx, session, actor, Some(&cmd.employee_no), true).await?;
    let only_org = (!target.all).then_some(target.person.org_id);
    let row = sqlx::query_as!(
        Assignment,
        r#"SELECT id, org_id, starts_on::text AS "start!", ends_on::text AS "end!", assignment
           FROM work_regime_assignments
           WHERE id = $1 AND employee_id = $2 AND ($3::uuid IS NULL OR org_id = $3)"#,
        parse_id(&cmd.assignment_id)?,
        target.person.id,
        only_org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    Ok((target, row))
}

pub(super) async fn close(
    pool: &PgPool,
    session: &Actor,
    cmd: CloseCommand,
) -> Result<Value, ApiProblem> {
    let payload = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        CLOSE,
        &[],
        |mut tx, actor| async move {
            let (target, row) = match settlement_target(&mut tx, session, &actor, &cmd).await {
                Ok(value) => value,
                Err(problem) => return (tx, Err(problem)),
            };
            let fields: &[&str] = if cmd.review_resolution.is_some() {
                &["facts", "version", "closedAt", "reviewResolution"]
            } else {
                &["facts", "version", "closedAt"]
            };
            let actor_id = actor.actor_id;
            let input = &cmd;
            command::run(
                tx,
                &actor,
                CLOSE,
                &cmd.request_id,
                &payload,
                fields,
                |mut tx| async move {
                    let result = save_settlement(&mut tx, actor_id, &target, &row, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save_settlement(
    tx: &mut Tx,
    actor_id: Uuid,
    target: &Subject,
    row: &Assignment,
    cmd: &CloseCommand,
) -> Result<Value, ApiProblem> {
    let (now, today) = db_today(tx).await?;
    let mut review = review_period(tx, target, row, now, &today).await?;
    if !review["closedAt"].is_null() {
        return Err(conflict("이미 확정된 근로시간제 정산입니다."));
    }
    if review["version"] != cmd.version {
        return Err(conflict("정산 근거가 변경되었습니다. 다시 조회하세요."));
    }
    let can_close = review["canClose"] == true;
    let with_review = review["canCloseWithReview"] == true;
    if !can_close && !with_review {
        return Err(conflict(
            "종료된 기간의 타각, 휴가와 검토 항목을 확인하세요.",
        ));
    }
    let accepted = match &cmd.review_resolution {
        Some(resolution) if with_review => {
            let calculated =
                rules::Settlement::deserialize(&review).map_err(|_| ApiProblem::internal())?;
            rules::can_resolve_work_regime_facts(&calculated, resolution)
        }
        Some(_) => false,
        None => !with_review,
    };
    if !accepted {
        return Err(ApiProblem::invalid(
            "검토 이슈 전체와 조치 및 급여 검토 근거를 확인하세요.",
        ));
    }
    review["closedAt"] = Value::String(format_instant(unix_ms(now)));
    review["canClose"] = Value::Bool(false);
    review["canCloseWithReview"] = Value::Bool(false);
    if let Some(resolution) = &cmd.review_resolution {
        review["reviewResolution"] = json!(resolution);
    }
    let from = review["from"].as_str().ok_or_else(ApiProblem::internal)?;
    let to = review["to"].as_str().ok_or_else(ApiProblem::internal)?;
    sqlx::query!(
        "INSERT INTO work_regime_settlements
         (assignment_id, employee_id, org_id, starts_on, ends_on, snapshot, closed_by, closed_at)
         VALUES ($1, $2, $3, $4::text::date, $5::text::date, $6, $7, $8)",
        row.id,
        target.person.id,
        row.org_id,
        from,
        to,
        review,
        actor_id,
        now
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    // 응답과 성공 감사는 TS처럼 요청의 대소문자를 보존한다.
    Ok(json!({ "id": cmd.assignment_id }))
}

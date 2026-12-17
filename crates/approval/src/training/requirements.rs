//! 필수 교육 배정, 개인별 이수 확인.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    time::db_today,
    validate::parse_id,
    write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    dto::{CompleteTrainingTarget, PublishTrainingRequirement, RequiredQuery},
    service::{conflict, denied, read_actor},
};

const PAGE_SIZE: i64 = 25;

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RequiredTrainingView {
    organizations: Vec<TrainingOrganization>,
    rules: Vec<TrainingRule>,
    #[schema(required)]
    selected_id: Option<Uuid>,
    targets: Vec<TrainingTarget>,
    total: i64,
    completed: i64,
    #[schema(format = Date)]
    today: String,
}

#[derive(Serialize, ToSchema)]
struct TrainingOrganization {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct TrainingRule {
    id: Uuid,
    course_name: String,
    org_name: String,
    #[schema(format = Date)]
    due_on: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct TrainingTarget {
    id: Uuid,
    employee_no: String,
    employee_name: String,
    #[schema(required, format = Date)]
    completed_on: Option<String>,
    #[schema(required)]
    evidence: Option<String>,
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("필수교육 대상을 찾을 수 없습니다.")
}

pub(super) async fn list(
    pool: &PgPool,
    session: &Actor,
    query: RequiredQuery,
) -> Result<RequiredTrainingView, ApiProblem> {
    let (mut tx, actor, manager) = read_actor(pool, session).await?;
    let employee = if manager {
        None
    } else {
        if !write::has(session, &actor, Permission::TrainingSelf) {
            return Err(denied());
        }
        Some(actor.employee_id.ok_or_else(denied)?)
    };
    let (_, today) = db_today(&mut tx).await?;
    let rules = sqlx::query_as!(
        TrainingRule,
        r#"SELECT r.id,c.name AS course_name,o.name AS org_name,r.due_on::text AS "due_on!"
           FROM training_requirements r JOIN organizations o ON o.id=r.org_id
           JOIN training_courses c ON c.id=r.course_id
           WHERE EXISTS (SELECT 1 FROM training_targets t WHERE t.requirement_id=r.id
                         AND ($1::uuid IS NULL OR t.employee_id=$1))
           ORDER BY r.due_on DESC,c.name,r.id"#,
        employee
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    // TS는 조회된 UUID의 문자열과 요청값을 대소문자까지 비교한다.
    let selected_id = if let Some(rule) = query.rule {
        Some(
            rules
                .iter()
                .find(|r| r.id.to_string() == rule)
                .ok_or_else(missing)?
                .id,
        )
    } else {
        rules.first().map(|r| r.id)
    };
    let organizations = if manager {
        sqlx::query_as!(
            TrainingOrganization,
            "SELECT id,name FROM organizations ORDER BY name,id"
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        vec![]
    };
    let mut view = RequiredTrainingView {
        organizations,
        rules,
        selected_id,
        targets: vec![],
        total: 0,
        completed: 0,
        today,
    };
    if let Some(id) = selected_id {
        let summary = sqlx::query!(
            r#"SELECT count(*) AS "total!",count(completed_on) AS "completed!" FROM training_targets
               WHERE requirement_id=$1 AND ($2::uuid IS NULL OR employee_id=$2)"#,
            id,
            employee
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        view.total = summary.total;
        view.completed = summary.completed;
        view.targets = sqlx::query_as!(TrainingTarget,
            "SELECT t.id,e.employee_no,e.name AS employee_name,t.completed_on::text AS completed_on,t.evidence
             FROM training_targets t JOIN employees e ON e.id=t.employee_id
             WHERE t.requirement_id=$1 AND ($2::uuid IS NULL OR t.employee_id=$2)
             ORDER BY e.employee_no,t.id LIMIT $3 OFFSET $4",
            id, employee, PAGE_SIZE, (query.page - 1) * PAGE_SIZE
        ).fetch_all(&mut *tx).await.map_err(|e| db_error(&e))?;
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(view)
}

pub(super) async fn assign(
    tx: &mut Tx,
    cmd: &PublishTrainingRequirement,
) -> Result<Value, ApiProblem> {
    let (_, today) = db_today(tx).await?;
    let org_id = parse_id(&cmd.org_id)?;
    let course_id = parse_id(&cmd.course_id)?;
    let org = sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1 FOR SHARE", org_id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    let active = sqlx::query_scalar!(
        "SELECT active FROM training_courses WHERE id=$1 FOR SHARE",
        course_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if org.is_none() || active != Some(true) || cmd.due_on < today {
        return Err(ApiProblem::invalid(
            "사용 중인 과정과 조직, 오늘 이후 기한을 선택하세요.",
        ));
    }
    let id = sqlx::query_scalar!(
        "INSERT INTO training_requirements (org_id,course_id,year,due_on,assigned_on)
         VALUES ($1,$2,extract(year FROM $3::text::date)::integer,$3::text::date,$4::text::date)
         ON CONFLICT DO NOTHING RETURNING id",
        org_id,
        course_id,
        cmd.due_on,
        today
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("같은 연도와 조직에 이미 배정한 과정입니다."))?;
    let assigned = sqlx::query!(
        "INSERT INTO training_targets (requirement_id,employee_id)
         SELECT $1::uuid,id FROM employees
         WHERE org_id=$2 AND status='ACTIVE' AND hire_date <= $3::text::date AND deleted_at IS NULL",
        id, org_id, today
    ).execute(&mut **tx).await.map_err(|e| db_error(&e))?.rows_affected();
    if assigned == 0 {
        return Err(ApiProblem::invalid(
            "선택한 조직에 배정할 재직자가 없습니다.",
        ));
    }
    Ok(json!({"id":id,"assigned":assigned}))
}

pub(super) async fn complete(
    tx: &mut Tx,
    actor_id: Uuid,
    cmd: &CompleteTrainingTarget,
) -> Result<Value, ApiProblem> {
    let target_id = parse_id(&cmd.target_id)?;
    let row = sqlx::query!(
        r#"SELECT r.assigned_on::text AS "assigned_on!",r.year,t.completed_on
           FROM training_targets t JOIN training_requirements r ON r.id=t.requirement_id
           WHERE t.id=$1 FOR UPDATE OF t"#,
        target_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    if row.completed_on.is_some() {
        return Err(conflict("이미 이수를 확인한 대상입니다."));
    }
    let (_, today) = db_today(tx).await?;
    if cmd.completed_on < row.assigned_on
        || &cmd.completed_on[..4] < row.year.to_string().as_str()
        || cmd.completed_on > today
    {
        return Err(ApiProblem::invalid(
            "배정일과 교육 연도를 확인하고 오늘까지의 이수일을 입력하세요.",
        ));
    }
    sqlx::query!(
        "UPDATE training_targets SET completed_on=$2::text::date,evidence=$3,recorded_by=$4 WHERE id=$1",
        target_id, cmd.completed_on, cmd.evidence, actor_id
    ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
    Ok(json!({"id":cmd.target_id}))
}

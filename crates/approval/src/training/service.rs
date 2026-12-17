//! 교육 과정과 모집 회차 조회 및 변경.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    time::{db_today, js_iso_string},
    validate::parse_id,
    version, write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    dto::{Command, TrainingCourseCommand, TrainingOfferingCommand},
    enrollment::used_seats,
    requirements,
};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrainingWorkspace {
    #[schema(format = Date)]
    today: String,
    can_manage: bool,
    can_apply: bool,
    courses: Vec<TrainingCourse>,
    offerings: Vec<TrainingOffering>,
    history: Vec<TrainingHistory>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct TrainingCourse {
    id: Uuid,
    code: String,
    name: String,
    active: bool,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct TrainingOffering {
    id: Uuid,
    course_id: Uuid,
    code: String,
    course_name: String,
    education_course_id: String,
    #[schema(format = Date)]
    enroll_from: String,
    #[schema(format = Date)]
    enroll_through: String,
    #[schema(format = Date)]
    starts_on: String,
    #[schema(format = Date)]
    ends_on: String,
    capacity: i32,
    open: bool,
    row_version: i32,
    reserved: i64,
    available: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct TrainingHistory {
    id: Uuid,
    course_code: String,
    course_name: String,
    #[schema(format = DateTime)]
    approved_at: String,
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("교육 과정 또는 회차를 찾을 수 없습니다.")
}

pub(super) fn denied() -> ApiProblem {
    ApiProblem::forbidden("교육 관리 권한을 확인하세요.")
}

pub(super) fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "CONFLICT")
}

pub(super) async fn read_actor(
    pool: &PgPool,
    session: &Actor,
) -> Result<(Tx, Actor, bool), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, crate::policy).await?;
    let manager = actor.data_scope == DataScope::All
        && write::has(session, &actor, Permission::TrainingManage);
    Ok((tx, actor, manager))
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
) -> Result<TrainingWorkspace, ApiProblem> {
    let (mut tx, actor, can_manage) = read_actor(pool, session).await?;
    let own = write::has(session, &actor, Permission::TrainingSelf);
    if !own && !can_manage {
        return Err(denied());
    }
    let (_, today) = db_today(&mut tx).await?;
    let person = match (own, actor.employee_id, actor.org_id) {
        (true, Some(id), Some(org)) => sqlx::query_scalar!(
            "SELECT id FROM employees WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL AND status='ACTIVE'",
            id, org
        ).fetch_optional(&mut *tx).await.map_err(|e| db_error(&e))?,
        _ => None,
    };
    let can_apply = person.is_some()
        && write::has(session, &actor, Permission::EducationDraft)
        && write::has(session, &actor, Permission::EducationSubmit);
    let offerings = sqlx::query!(
        r#"SELECT o.id,o.course_id,e.code,e.name AS course_name,o.education_course_id,
                  o.enroll_from::text AS "enroll_from!",o.enroll_through::text AS "enroll_through!",
                  o.starts_on::text AS "starts_on!",o.ends_on::text AS "ends_on!",
                  o.capacity,o.open,c.active,o.row_version,coalesce(r.reserved,0) AS "reserved!"
           FROM training_offerings o JOIN training_courses c ON c.id=o.course_id
           JOIN education_courses e ON e.id=o.education_course_id
           LEFT JOIN (SELECT s.course_id,count(*) AS reserved FROM education_submissions s
                      JOIN approval_requests a ON a.id=s.approval_id
                      WHERE a.status IN ('PENDING','APPROVED') GROUP BY s.course_id) r
               ON r.course_id=o.education_course_id
           ORDER BY o.starts_on,e.code"#
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .into_iter()
    .filter_map(|row| {
        let available = row.active
            && row.open
            && today >= row.enroll_from
            && today <= row.enroll_through
            && row.reserved < i64::from(row.capacity);
        (can_manage || available).then_some(TrainingOffering {
            id: row.id,
            course_id: row.course_id,
            code: row.code,
            course_name: row.course_name,
            education_course_id: row.education_course_id,
            enroll_from: row.enroll_from,
            enroll_through: row.enroll_through,
            starts_on: row.starts_on,
            ends_on: row.ends_on,
            capacity: row.capacity,
            open: row.open,
            row_version: row.row_version,
            reserved: row.reserved,
            available,
        })
    })
    .collect();
    let mut history = Vec::new();
    if own {
        let rows = sqlx::query!(
            r#"SELECT a.id,s.course_code,s.course_name,
                      floor(extract(epoch FROM a.closed_at)*1000)::bigint AS "approved_ms!"
               FROM approval_requests a JOIN education_submissions s ON s.approval_id=a.id
               WHERE a.owner_id=$1 AND a.status='APPROVED' AND a.closed_at IS NOT NULL
               ORDER BY a.closed_at DESC,a.id DESC"#,
            actor.actor_id
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        for row in rows {
            history.push(TrainingHistory {
                id: row.id,
                course_code: row.course_code,
                course_name: row.course_name,
                approved_at: js_iso_string(row.approved_ms).ok_or_else(ApiProblem::internal)?,
            });
        }
    }
    let courses = if can_manage {
        sqlx::query_as!(
            TrainingCourse,
            "SELECT id,code,name,active,row_version FROM training_courses ORDER BY code"
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        Vec::new()
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(TrainingWorkspace {
        today,
        can_manage,
        can_apply,
        courses,
        offerings,
        history,
    })
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: Command,
) -> Result<Value, ApiProblem> {
    let payload = cmd.hash_input();
    let (operation, request_id, fields) = cmd.audit();
    let input = &cmd;
    write::authorized_write(
        pool,
        session,
        crate::policy,
        operation,
        &[Permission::TrainingManage],
        |tx, actor| async move {
            if actor.data_scope != DataScope::All {
                return (tx, Err(denied()));
            }
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                operation,
                request_id,
                &payload,
                fields,
                |mut tx| async move {
                    let result = match input {
                        Command::Course(c) => save_course(&mut tx, c).await,
                        Command::Offering(c) => save_offering(&mut tx, c).await,
                        Command::Assign(c) => requirements::assign(&mut tx, c).await,
                        Command::Complete(c) => requirements::complete(&mut tx, actor_id, c).await,
                    };
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save_course(tx: &mut Tx, cmd: &TrainingCourseCommand) -> Result<Value, ApiProblem> {
    let Some(raw_id) = &cmd.id else {
        let id = sqlx::query_scalar!(
            "INSERT INTO training_courses (code,name,active) VALUES ($1,$2,$3)
             ON CONFLICT DO NOTHING RETURNING id",
            cmd.code,
            cmd.name,
            cmd.active
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("이미 사용 중인 교육 과정 코드입니다."))?;
        return Ok(json!({"id":id}));
    };
    let id = parse_id(raw_id)?;
    let course = sqlx::query!(
        "SELECT code,row_version FROM training_courses WHERE id=$1 FOR UPDATE",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    if Some(i64::from(course.row_version)) != cmd.row_version {
        return Err(conflict("과정이 변경되었습니다. 목록을 다시 조회하세요."));
    }
    if course.code != cmd.code {
        return Err(ApiProblem::invalid("등록한 교육 과정 코드는 고정됩니다."));
    }
    sqlx::query!(
        "UPDATE training_courses SET code=$2,name=$3,active=$4,row_version=$5 WHERE id=$1",
        id,
        cmd.code,
        cmd.name,
        cmd.active,
        version::next(course.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":raw_id}))
}

async fn save_offering(tx: &mut Tx, cmd: &TrainingOfferingCommand) -> Result<Value, ApiProblem> {
    let course_id = parse_id(&cmd.course_id)?;
    if let Some(raw_id) = &cmd.id {
        let id = parse_id(raw_id)?;
        let offering = sqlx::query!(
            "SELECT row_version,course_id,education_course_id FROM training_offerings WHERE id=$1 FOR UPDATE",
            id
        ).fetch_optional(&mut **tx).await.map_err(|e| db_error(&e))?.ok_or_else(missing)?;
        if Some(i64::from(offering.row_version)) != cmd.row_version {
            return Err(conflict("회차가 변경되었습니다. 목록을 다시 조회하세요."));
        }
        let code = sqlx::query_scalar!(
            "SELECT code FROM education_courses WHERE id=$1",
            offering.education_course_id
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        if offering.course_id.to_string() != cmd.course_id || code != cmd.code {
            return Err(ApiProblem::invalid(
                "등록한 교육 회차의 과정과 코드는 고정됩니다.",
            ));
        }
        if i64::from(cmd.capacity) < used_seats(tx, &offering.education_course_id).await? {
            return Err(conflict("확보된 좌석 수보다 정원을 줄일 수 없습니다."));
        }
        sqlx::query!(
            "UPDATE training_offerings SET course_id=$2,enroll_from=$3::text::date,enroll_through=$4::text::date,
             starts_on=$5::text::date,ends_on=$6::text::date,capacity=$7,open=$8,row_version=$9 WHERE id=$1",
            id, course_id, cmd.enroll_from, cmd.enroll_through, cmd.starts_on, cmd.ends_on,
            cmd.capacity, cmd.open, version::next(offering.row_version)?
        ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
        return Ok(json!({"id":raw_id}));
    }
    let course = sqlx::query!(
        "SELECT active,name FROM training_courses WHERE id=$1 FOR SHARE",
        course_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .filter(|c| c.active)
    .ok_or_else(|| ApiProblem::invalid("사용 중인 교육 과정을 선택하세요."))?;
    // 회차를 개설할 때의 교육명을 신청용 과정에 저장한다.
    let adapter = sqlx::query_scalar!(
        "INSERT INTO education_courses (id,code,name,accepting_requests)
         VALUES ('TR'||left(replace(gen_random_uuid()::text,'-',''),18),$1,$2,true)
         ON CONFLICT DO NOTHING RETURNING id",
        cmd.code,
        course.name
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict("이미 사용 중인 교육 회차 코드입니다."))?;
    let id = sqlx::query_scalar!(
        "INSERT INTO training_offerings
            (course_id,education_course_id,enroll_from,enroll_through,starts_on,ends_on,capacity,open)
         VALUES ($1,$2,$3::text::date,$4::text::date,$5::text::date,$6::text::date,$7,$8) RETURNING id",
        course_id, adapter, cmd.enroll_from, cmd.enroll_through, cmd.starts_on, cmd.ends_on, cmd.capacity, cmd.open
    ).fetch_one(&mut **tx).await.map_err(|e| db_error(&e))?;
    Ok(json!({"id":id}))
}

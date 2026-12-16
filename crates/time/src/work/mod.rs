//! 일별 근무표와 타각 정정, 월마감.
mod change;
mod dto;
mod read;
mod routes;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    validate::validation_problem,
};
use uuid::Uuid;

use crate::{attendance::identity, validation::check_date};
pub(crate) use routes::router;

struct Person {
    id: Uuid,
    org_id: Uuid,
    name: String,
    employee_no: String,
    hire_date: String,
    retired_on: Option<String>,
}

fn parse_work_date(raw: &str) -> Result<String, ApiProblem> {
    let mut errors = Vec::new();
    check_date(raw, |message| errors.push((Vec::new(), message.to_owned())));
    if errors.is_empty() {
        Ok(raw.to_owned())
    } else {
        Err(validation_problem(errors))
    }
}

// 팀 권한이 있어도 본인과 같은 조직에서만 사번으로 조회할 수 있다.
async fn subject(
    tx: &mut Tx,
    session: &Actor,
    employee_no: Option<&str>,
    writing: bool,
) -> Result<(Person, Uuid, bool), ApiProblem> {
    let (person, actor) = identity(tx, session, employee_no.is_some(), writing).await?;
    let target = if writing {
        sqlx::query_as!(
            Person,
            r#"SELECT id,org_id,name,employee_no,hire_date::text AS "hire_date!",retired_on::text AS retired_on
               FROM employees WHERE org_id=$1 AND deleted_at IS NULL
               AND CASE WHEN $2::text IS NULL THEN id=$3 ELSE employee_no=$2 END FOR UPDATE"#,
            person.org_id,
            employee_no,
            person.id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Person,
            r#"SELECT id,org_id,name,employee_no,hire_date::text AS "hire_date!",retired_on::text AS retired_on
               FROM employees WHERE org_id=$1 AND deleted_at IS NULL
               AND CASE WHEN $2::text IS NULL THEN id=$3 ELSE employee_no=$2 END"#,
            person.org_id,
            employee_no,
            person.id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("소속 직원을 찾을 수 없습니다."))?;
    let is_self = target.id == person.id;
    Ok((target, actor, is_self))
}

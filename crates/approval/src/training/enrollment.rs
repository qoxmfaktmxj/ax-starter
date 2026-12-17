//! 교육 신청의 좌석 검사. 회차와 연계되지 않은 기존 교육 과정은 좌석을 제한하지 않는다.
use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::db_today,
};
use serde::Serialize;
use uuid::Uuid;

use super::service::conflict;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrainingSeat {
    pub offering_version: i32,
    pub course_version: i32,
}

/// 교육 과정 목록에서 training_offerings를 외부 테이블로 사용하는 상관 서브쿼리.
pub fn reserved_seats_sql() -> &'static str {
    "(SELECT count(*)::int FROM education_submissions s
      JOIN approval_requests a ON a.id=s.approval_id
      WHERE s.course_id=training_offerings.education_course_id AND a.status IN ('PENDING','APPROVED'))"
}

pub async fn used_seats(tx: &mut Tx, education_course_id: &str) -> Result<i64, ApiProblem> {
    sqlx::query_scalar!(
        r#"SELECT count(*) AS "total!" FROM education_submissions s
           JOIN approval_requests a ON a.id=s.approval_id
           WHERE s.course_id=$1 AND a.status IN ('PENDING','APPROVED')"#,
        education_course_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

struct Offering {
    course_id: Uuid,
    row_version: i32,
    open: bool,
    enroll_from: String,
    enroll_through: String,
    capacity: i32,
}

pub async fn check_training_seat(
    tx: &mut Tx,
    course_id: &str,
    employee_id: Uuid,
    writing: bool,
) -> Result<Option<TrainingSeat>, ApiProblem> {
    let offering = if writing {
        sqlx::query_as!(
            Offering,
            r#"SELECT course_id,row_version,open,enroll_from::text AS "enroll_from!",
                      enroll_through::text AS "enroll_through!",capacity
               FROM training_offerings WHERE education_course_id=$1 FOR UPDATE"#,
            course_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Offering,
            r#"SELECT course_id,row_version,open,enroll_from::text AS "enroll_from!",
                      enroll_through::text AS "enroll_through!",capacity
               FROM training_offerings WHERE education_course_id=$1 FOR SHARE"#,
            course_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?;
    let Some(offering) = offering else {
        return Ok(None);
    };
    let master = sqlx::query!(
        "SELECT active,row_version FROM training_courses WHERE id=$1 FOR SHARE",
        offering.course_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (_, today) = db_today(tx).await?;
    if !master.active
        || !offering.open
        || today < offering.enroll_from
        || today > offering.enroll_through
    {
        return Err(ApiProblem::invalid("모집 중인 교육 과정을 선택하세요."));
    }
    let duplicate = sqlx::query_scalar!(
        "SELECT a.id FROM education_submissions s
         JOIN approval_requests a ON a.id=s.approval_id
         WHERE s.course_id=$1 AND a.employee_id=$2 AND a.status IN ('PENDING','APPROVED') LIMIT 1",
        course_id,
        employee_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if duplicate.is_some() {
        return Err(conflict("이 회차에 접수 또는 승인된 신청이 있습니다."));
    }
    if used_seats(tx, course_id).await? >= i64::from(offering.capacity) {
        return Err(conflict("교육 회차 정원이 찼습니다."));
    }
    Ok(Some(TrainingSeat {
        offering_version: offering.row_version,
        course_version: master.row_version,
    }))
}

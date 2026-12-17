use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EducationSnapshot {
    pub course_id: String,
    pub course_code: String,
    pub course_name: String,
    pub reason: String,
}

pub(super) fn not_found() -> ApiProblem {
    ApiProblem::not_found("신청서를 찾을 수 없습니다.")
}

pub async fn education_snapshot(tx: &mut Tx, id: Uuid) -> Result<EducationSnapshot, ApiProblem> {
    sqlx::query_as!(
        EducationSnapshot,
        "SELECT course_id,course_code,course_name,reason FROM education_submissions WHERE approval_id=$1",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)
}

pub async fn assert_open_draft(tx: &mut Tx, draft_id: Uuid) -> Result<(), ApiProblem> {
    let approval_id = sqlx::query_scalar!(
        "SELECT approval_id FROM education_submissions WHERE draft_id=$1",
        draft_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if approval_id.is_some() {
        let mut error = ApiProblem::conflict("이미 접수된 신청입니다.", "ALREADY_SUBMITTED");
        error.approval_id = approval_id;
        return Err(error);
    }
    Ok(())
}

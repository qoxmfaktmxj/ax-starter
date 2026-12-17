//! 내 신청함과 초안 저장. TS packages/server/education-requests/service.ts.
use super::{EducationCourse, assert_open_draft, dto::*, latest};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{self, Tx, db_error},
    time::{business_date, server_time},
    validate::{is_uuid, parse_id},
    version,
    write::RowLock,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const SAVE: &str = "education.draft.save";

fn missing() -> ApiProblem {
    ApiProblem::not_found("신청서를 찾을 수 없습니다")
}

pub(super) async fn inbox(pool: &PgPool, session: &Actor) -> Result<EducationInbox, ApiProblem> {
    let (mut tx, actor) = latest::begin_read(pool, session).await?;
    let drafts = latest::summaries(&mut tx, actor.actor_id, None).await?;
    let day = business_date(server_time(&mut tx).await?);
    let courses = sqlx::query_file!("src/education/sql/catalog.sql", day)
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .into_iter()
        .map(|r| EducationCourseOption {
            course: EducationCourse {
                id: r.id,
                code: r.code,
                name: r.name,
            },
            accepting_requests: r.accepting_requests,
            available: r.available,
        })
        .collect();
    let account = sqlx::query_scalar!("SELECT subject FROM app_users WHERE id=$1", actor.actor_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let employee = if let (Some(id), Some(org)) = (actor.employee_id, actor.org_id) {
        sqlx::query_as!(
            EducationEmployee,
            "SELECT employee_no,name FROM employees WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL",
            id,
            org
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        None
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(EducationInbox {
        drafts,
        courses,
        applicant: EducationApplicant { account, employee },
    })
}

pub(super) async fn detail(
    pool: &PgPool,
    session: &Actor,
    id: &str,
) -> Result<EducationDraft, ApiProblem> {
    let (mut tx, actor) = latest::begin_read(pool, session).await?;
    if !is_uuid(id) {
        return Err(missing());
    }
    let row = sqlx::query!(
        r#"SELECT d.id,d.row_version,d.reason,floor(extract(epoch FROM d.updated_at)*1000)::int8 AS "updated_ms!",
             c.id AS "course_id?",c.code AS "course_code?",c.name AS "course_name?"
           FROM education_drafts d LEFT JOIN education_courses c ON d.course_id=c.id
           WHERE d.owner_id=$1 AND d.id=$2"#,
        actor.actor_id,
        parse_id(id)?
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    assert_open_draft(&mut tx, row.id).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(EducationDraft {
        summary: latest::summary(
            row.id,
            row.row_version,
            row.updated_ms,
            row.course_id,
            row.course_code,
            row.course_name,
        )?,
        reason: row.reason,
    })
}

async fn persist(
    tx: &mut Tx,
    owner_id: Uuid,
    request: &EducationRequestSave,
) -> Result<SavedEducationDraft, ApiProblem> {
    let target = if let EducationRequestSave::Update(update) = request {
        let id = parse_id(&update.id)?;
        let current = sqlx::query_scalar!(
            "SELECT row_version FROM education_drafts WHERE owner_id=$1 AND id=$2 FOR UPDATE",
            owner_id,
            id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)?;
        assert_open_draft(tx, id).await?;
        if i64::from(current) != update.row_version {
            return Err(ApiProblem::conflict(
                "다른 화면에서 저장한 내용이 있습니다. 최신 초안을 확인하세요.",
                "VERSION_CONFLICT",
            ));
        }
        Some((id, current))
    } else {
        None
    };
    let (course_id, reason) = request.content();
    if let Some(course) = course_id {
        sqlx::query_scalar!(
            "SELECT id FROM education_courses WHERE id=$1 FOR KEY SHARE",
            course
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::invalid("교육 과정을 다시 선택하세요."))?;
    }
    if let Some((id, current)) = target {
        sqlx::query_as!(
            SavedEducationDraft,
            "UPDATE education_drafts SET course_id=$4,reason=$5,row_version=$6,
                updated_at=date_trunc('milliseconds',$7::timestamptz)
             WHERE id=$1 AND owner_id=$2 AND row_version=$3 RETURNING id,row_version",
            id,
            owner_id,
            current,
            course_id,
            reason,
            version::next(current)?,
            time::OffsetDateTime::now_utc()
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::conflict("최신 초안을 확인하세요.", "VERSION_CONFLICT"))
    } else {
        sqlx::query_as!(
            SavedEducationDraft,
            "INSERT INTO education_drafts(owner_id,course_id,reason) VALUES ($1,$2,$3) RETURNING id,row_version",
            owner_id,
            course_id,
            reason
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))
    }
}

// 저장 중 발생한 업무 오류도 결과와 감사를 함께 확정한다. 입력 오류와 DB 오류는 이 경로에 넣지 않는다.
async fn save_transaction(
    pool: &PgPool,
    session: &Actor,
    raw: &Value,
) -> Result<(StatusCode, Value), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = latest::get_actor(&mut tx, session, RowLock::NoKeyUpdate).await?;
    let request = EducationRequestSave::parse(raw)?;
    let key = request.request_id();
    let hash = command::digest(&request.hash_input());
    if let Some(prior) = command::lookup(&mut tx, actor.actor_id, SAVE, key).await? {
        if prior.authz_version != actor.authz_version {
            return Err(ApiProblem::forbidden("권한이 변경되었습니다"));
        }
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "같은 요청 ID에 다른 내용이 있습니다",
                "IDEMPOTENCY_KEY_REUSED",
            ));
        }
        if let Some(id) = prior.result["id"].as_str() {
            assert_open_draft(&mut tx, parse_id(id)?).await?;
        }
        let status = u16::try_from(prior.http_status)
            .ok()
            .and_then(|s| StatusCode::from_u16(s).ok())
            .ok_or_else(ApiProblem::internal)?;
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok((status, prior.result));
    }
    let (status, body, event) = match persist(&mut tx, actor.actor_id, &request).await {
        Ok(saved) => {
            let mut event = AuditEvent::new(&actor, SAVE, AuditOutcome::Success);
            event.subject_ids.push(saved.id.to_string());
            event.changed_fields = vec!["courseId".to_owned(), "reason".to_owned()];
            (StatusCode::OK, json!(saved), event)
        }
        Err(error) if error.status.is_client_error() => {
            let mut body = json!({"code":error.code,"message":error.message});
            if let Some(id) = error.approval_id {
                body["approvalId"] = json!(id);
            }
            (
                error.status,
                body,
                AuditEvent::new(&actor, SAVE, AuditOutcome::Failed),
            )
        }
        Err(error) => return Err(error),
    };
    command::store(
        &mut tx,
        actor.actor_id,
        SAVE,
        key,
        &hash,
        actor.authz_version,
        status.as_u16(),
        &body,
    )
    .await?;
    audit::write(&mut tx, event).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok((status, body))
}

pub(super) async fn save(pool: &PgPool, session: &Actor, raw: &Value) -> Result<Value, ApiProblem> {
    match save_transaction(pool, session, raw).await {
        Ok((StatusCode::OK, body)) => Ok(body),
        Ok((status, body)) => {
            let mut error = ApiProblem::new(
                status,
                body["code"].as_str().ok_or_else(ApiProblem::internal)?,
                body["message"].as_str().ok_or_else(ApiProblem::internal)?,
            );
            error.approval_id = body["approvalId"].as_str().map(parse_id).transpose()?;
            Err(error)
        }
        Err(error) => {
            let outcome = if error.status == StatusCode::FORBIDDEN {
                AuditOutcome::Denied
            } else {
                AuditOutcome::Failed
            };
            audit::write_failure(pool, AuditEvent::new(session, SAVE, outcome)).await?;
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn catalog_uses_training_reservations() {
        // SQLx는 정적 쿼리를 요구하므로 교육 회차의 공통 좌석 조건과 직접 대조한다.
        let seats = crate::training::enrollment::reserved_seats_sql();
        let compact = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(compact(include_str!("sql/catalog.sql")).contains(&compact(seats)));
    }
}

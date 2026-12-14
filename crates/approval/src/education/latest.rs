//! TS `packages/server/education-requests/service.ts:44-101` `getActor`, `draftSummaries`, `toSummary`,
//! `getLatestEducationDraft`.

use std::collections::BTreeSet;

use ax_auth::policy::can;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::db_error,
    time::js_iso_string,
    write::{self, RowLock},
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

// `EducationCourse`(packages/contracts/education-requests.ts). 초안 요약에는 `available`이 없다.
// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct EducationCourse {
    pub id: String,
    pub code: String,
    pub name: String,
}

// `EducationDraftSummary`. status는 언제나 "DRAFT"다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EducationDraftSummary {
    pub id: Uuid,
    pub row_version: i32,
    #[schema(format = DateTime)]
    pub updated_at: String,
    pub course: Option<EducationCourse>,
    #[schema(value_type = String, pattern = "^DRAFT$")]
    pub status: &'static str,
}

fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

/// TS `getLatestEducationDraft`(service.ts:90). REPEATABLE READ 읽기 전용 트랜잭션에서 `getActor`
/// (service.ts:44-60, 잠금 없음) 뒤 상신하지 않은 최근 초안 하나를 준다.
pub async fn latest_draft(
    pool: &PgPool,
    actor: &Actor,
) -> Result<Option<EducationDraftSummary>, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    if !can(actor, Permission::EducationDraft) {
        return Err(ApiProblem::forbidden("내 신청함 접근 권한이 없습니다"));
    }
    let current = write::reload(&mut tx, actor, RowLock::Unlocked, policy)
        .await?
        .filter(|current| {
            current.authz_version == actor.authz_version && can(current, Permission::EducationDraft)
        })
        .ok_or_else(|| ApiProblem::forbidden("내 신청함 접근 권한이 변경되었습니다"))?;
    let row = sqlx::query_file!("src/education/sql/latest.sql", current.actor_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let Some(row) = row else {
        return Ok(None);
    };
    // drizzle 왼쪽 조인 중첩 객체는 열이 모두 null일 때 null이다. 과정 열은 모두 NOT NULL이라 조인 행이
    // 없을 때와 같다.
    let course = match (row.course_id, row.course_code, row.course_name) {
        (Some(id), Some(code), Some(name)) => Some(EducationCourse { id, code, name }),
        _ => None,
    };
    Ok(Some(EducationDraftSummary {
        id: row.id,
        row_version: row.row_version,
        // service.ts:87 `toSummary`: JS Date 범위 밖이면 toISOString이 RangeError를 던지는 자리라 500이다.
        updated_at: js_iso_string(row.updated_ms).ok_or_else(ApiProblem::internal)?,
        course,
        status: "DRAFT",
    }))
}

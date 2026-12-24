//! TS `packages/server/audit/service.ts`의 `listAuditEvents`.

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    db::db_error,
    time::js_iso_string,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::js_date;

/// service.ts:8.
const PAGE_SIZE: i64 = 100;

// db/schema.ts `auditEvents`의 `select()` 전체 행. 키 순서는 열 선언 순서다. OpenAPI 계약에 설명이 들어가지
// 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = AuditEvent)]
pub(super) struct Event {
    id: Uuid,
    actor_id: Option<Uuid>,
    #[schema(format = DateTime)]
    occurred_at: String,
    correlation_id: Uuid,
    action: String,
    outcome: String,
    #[schema(value_type = Option<Vec<String>>)]
    subject_ids: Option<Value>,
    source: String,
    client: Option<String>,
    #[schema(value_type = Option<Vec<String>>)]
    changed_fields: Option<Value>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct AuditEvents {
    rows: Vec<Event>,
}

// `range.from ? ... : undefined`: 빈 문자열은 없는 것이다. 읽히지 않는 값은 JS에서 Invalid Date가 되어
// drizzle이 쿼리를 만들다 RangeError를 던지고 errorResponse가 500으로 바꾼다.
fn bound(value: Option<&str>) -> Result<Option<String>, ApiProblem> {
    match value {
        None | Some("") => Ok(None),
        Some(text) => js_date::parse(text)
            .and_then(js_iso_string)
            .map(Some)
            .ok_or_else(ApiProblem::internal),
    }
}

/// 감사 기록은 조직 경계를 넘는 사원 변경 이력을 담으므로 전사 범위 계정만 조회한다(service.ts:15-17).
pub(super) async fn list(
    pool: &PgPool,
    actor: &Actor,
    from: Option<&str>,
    to: Option<&str>,
) -> Result<AuditEvents, ApiProblem> {
    if !actor.permissions.contains(&Permission::AuditRead) {
        return Err(ApiProblem::forbidden("감사 기록 권한이 없습니다"));
    }
    if actor.data_scope != DataScope::All {
        return Err(ApiProblem::forbidden(
            "감사 기록은 전사 범위 계정만 조회할 수 있습니다",
        ));
    }
    let (from, to) = (bound(from)?, bound(to)?);
    let rows = sqlx::query_file_as!(Event, "src/audit/sql/list.sql", from, to, PAGE_SIZE)
        .fetch_all(pool)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(AuditEvents { rows })
}

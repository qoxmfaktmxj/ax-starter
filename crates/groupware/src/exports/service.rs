//! TS `packages/server/exports/service.ts` `requestExport`, `getExportJob`, `authorizeExportDownload`.
//! 접수 제한(429 `EXPORT_LIMIT`)은 TS에 없는 추가 규칙이다(spec D12, 계획 Task 9.1).

use ax_auth::policy::can;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    lock,
    time::js_iso_string,
    validate::pg_uuid,
};
use ax_org::employees::scope_filter;
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::Value;
use sqlx::{PgExecutor, PgPool};
use utoipa::ToSchema;
use uuid::Uuid;

use super::dto::ExportRequest;

/// 같은 actor의 진행 중, 재시도 대기 출력이 이 수 이상이면 새 요청을 거절한다.
const ACTIVE_LIMIT: i32 = 3;
const NOT_FOUND: &str = "출력 작업을 찾을 수 없습니다";
const REUSED: &str = "같은 요청 ID에 다른 내용이 있습니다";

// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ExportAccepted)]
pub(super) struct Accepted {
    job_id: Uuid,
    status: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ExportJob)]
pub(super) struct Job {
    id: Uuid,
    status: String,
    format: String,
    #[schema(format = DateTime)]
    snapshot_at: Option<String>,
    error_code: Option<String>,
}

/// 내려받기를 허가한 출력물.
pub(super) struct Download {
    pub object_key: String,
    pub content_type: String,
    pub size: i64,
    pub subject_ids: Vec<String>,
}

struct Existing {
    id: Uuid,
    payload_hash: String,
    authz_version: i32,
    status: String,
}

struct JobRecord {
    id: Uuid,
    status: String,
    format: String,
    snapshot_ms: Option<i64>,
    error_code: Option<String>,
    artifact_id: Option<Uuid>,
    authz_version: i32,
    subject_ids: Option<Value>,
}

struct Artifact {
    object_key: String,
    content_type: String,
    size: i64,
    available: bool,
}

async fn find<'e>(
    executor: impl PgExecutor<'e>,
    actor: &Actor,
    request_id: &str,
) -> Result<Option<Existing>, ApiProblem> {
    sqlx::query_file_as!(
        Existing,
        "src/exports/sql/find.sql",
        actor.actor_id,
        request_id
    )
    .fetch_optional(executor)
    .await
    .map_err(|error| db_error(&error))
}

/// service.ts:41-52 저장된 같은 요청 ID: 해시가 다르면 409, 권한 버전이 바뀌었으면 403, 아니면 저장 결과다.
fn replay(existing: Existing, hash: &str, actor: &Actor) -> Result<Accepted, ApiProblem> {
    if existing.payload_hash != hash {
        return Err(ApiProblem::conflict(REUSED, "IDEMPOTENCY_KEY_REUSED"));
    }
    if existing.authz_version != actor.authz_version {
        return Err(ApiProblem::forbidden("권한이 변경되었습니다"));
    }
    Ok(Accepted {
        job_id: existing.id,
        status: existing.status,
    })
}

fn unique_violation(error: &sqlx::Error) -> bool {
    error
        .as_database_error()
        .is_some_and(|db| db.code().as_deref() == Some("23505"))
}

/// service.ts:16 `requestExport`. actor 잠금(`hashtextextended(<actorId>, 0)`) 안에서 같은 요청 ID를 먼저 찾고,
/// 없을 때만 접수 제한을 센 뒤 작업 행과 `export.request` 감사를 한 트랜잭션에 쓴다.
/// 잠금을 잡지 않는 Next가 같은 키를 먼저 넣어 23505가 나면 TS처럼 저장된 행으로 다시 판정한다.
pub(super) async fn request(
    pool: &PgPool,
    actor: &Actor,
    request: ExportRequest,
) -> Result<Accepted, ApiProblem> {
    if !can(actor, Permission::EmpExport) {
        return Err(ApiProblem::forbidden("출력 권한이 없습니다"));
    }
    let hash = command::digest(&request.hash_input());
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    lock::xact_text(&mut tx, &actor.actor_id.to_string()).await?;
    if let Some(existing) = find(&mut *tx, actor, &request.request_id).await? {
        return replay(existing, &hash, actor);
    }
    let active = sqlx::query_file_scalar!("src/exports/sql/active.sql", actor.actor_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    if active >= ACTIVE_LIMIT {
        return Err(ApiProblem::new(
            StatusCode::TOO_MANY_REQUESTS,
            "EXPORT_LIMIT",
            "진행 중인 출력이 많습니다. 잠시 뒤 다시 시도하세요.",
        ));
    }
    match insert(tx, actor, &request, &hash).await {
        Ok(id) => Ok(Accepted {
            job_id: id,
            status: "PENDING".to_owned(),
        }),
        Err(Inserted::Duplicate) => {
            // service.ts:84-104: 같은 해시와 권한 버전이면 저장 결과, 아니면 409다.
            match find(pool, actor, &request.request_id).await? {
                Some(same)
                    if same.payload_hash == hash && same.authz_version == actor.authz_version =>
                {
                    Ok(Accepted {
                        job_id: same.id,
                        status: same.status,
                    })
                }
                _ => Err(ApiProblem::conflict(REUSED, "IDEMPOTENCY_KEY_REUSED")),
            }
        }
        Err(Inserted::Failed(problem)) => Err(problem),
    }
}

enum Inserted {
    Duplicate,
    Failed(ApiProblem),
}

async fn insert(
    mut tx: Tx,
    actor: &Actor,
    request: &ExportRequest,
    hash: &str,
) -> Result<Uuid, Inserted> {
    let id = sqlx::query_file_scalar!(
        "src/exports/sql/insert.sql",
        actor.actor_id,
        request.request_id,
        hash,
        request.format,
        request.stored(),
        actor.authz_version
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| {
        if unique_violation(&error) {
            Inserted::Duplicate
        } else {
            Inserted::Failed(db_error(&error))
        }
    })?;
    let event = AuditEvent::new(actor, "export.request", AuditOutcome::Success);
    audit::write(&mut tx, event)
        .await
        .map_err(Inserted::Failed)?;
    tx.commit().await.map_err(|error| {
        if unique_violation(&error) {
            Inserted::Duplicate
        } else {
            Inserted::Failed(db_error(&error))
        }
    })?;
    Ok(id)
}

/// 경로의 작업 id. TS는 원문을 그대로 uuid 열과 비교해 Postgres가 받지 않는 값이면 질의 오류 500이다.
fn job_id(raw: &str) -> Result<Uuid, ApiProblem> {
    pg_uuid(raw).ok_or_else(|| {
        tracing::error!("invalid input syntax for type uuid");
        ApiProblem::internal()
    })
}

async fn job(pool: &PgPool, actor: &Actor, raw_id: &str) -> Result<JobRecord, ApiProblem> {
    let id = job_id(raw_id)?;
    sqlx::query_file_as!(JobRecord, "src/exports/sql/job.sql", id, actor.actor_id)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| ApiProblem::not_found(NOT_FOUND))
}

/// service.ts:108 `getExportJob`. 다른 actor의 작업은 404다.
pub(super) async fn get(pool: &PgPool, actor: &Actor, raw_id: &str) -> Result<Job, ApiProblem> {
    let job = job(pool, actor, raw_id).await?;
    let snapshot_at = job
        .snapshot_ms
        .map(|ms| js_iso_string(ms).ok_or_else(ApiProblem::internal))
        .transpose()?;
    Ok(Job {
        id: job.id,
        status: job.status,
        format: job.format,
        snapshot_at,
        error_code: job.error_code,
    })
}

/// `subject_ids` jsonb(`string[] | null`). 문자열 배열이 아니면 TS가 질의에서 실패하는 자리라 500이다.
fn subject_ids(value: Option<Value>) -> Result<Vec<String>, ApiProblem> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items
            .into_iter()
            .map(|item| match item {
                Value::String(id) => Ok(id),
                _ => Err(ApiProblem::internal()),
            })
            .collect(),
        Some(_) => Err(ApiProblem::internal()),
    }
}

/// service.ts:126 `authorizeExportDownload`. 작업 404, 미완료 403, 권한 변경 403, 대상 범위 변경 403,
/// 출력물 상태 403 순서로 본다.
pub(super) async fn authorize_download(
    pool: &PgPool,
    actor: &Actor,
    raw_id: &str,
) -> Result<Download, ApiProblem> {
    let job = job(pool, actor, raw_id).await?;
    let artifact_id = match job.artifact_id {
        Some(id) if job.status == "SUCCEEDED" => id,
        _ => return Err(ApiProblem::forbidden("아직 받을 수 없는 출력물입니다")),
    };
    if !can(actor, Permission::EmpExport) || actor.authz_version != job.authz_version {
        return Err(ApiProblem::forbidden(
            "권한이 변경되었습니다. 다시 생성하세요",
        ));
    }
    let subject_ids = subject_ids(job.subject_ids)?;
    if !subject_ids.is_empty() {
        let (org, employee) = scope_filter(actor).binds()?;
        let visible =
            sqlx::query_file_scalar!("src/exports/sql/visible.sql", &subject_ids, org, employee)
                .fetch_one(pool)
                .await
                .map_err(|error| db_error(&error))?;
        if usize::try_from(visible).ok() != Some(subject_ids.len()) {
            return Err(ApiProblem::forbidden(
                "대상 범위가 변경되었습니다. 다시 생성하세요",
            ));
        }
    }
    let artifact = sqlx::query_file_as!(Artifact, "src/exports/sql/artifact.sql", artifact_id)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?
        .filter(|artifact| artifact.available)
        .ok_or_else(|| ApiProblem::forbidden("출력물을 다시 생성하세요"))?;
    Ok(Download {
        object_key: artifact.object_key,
        content_type: artifact.content_type,
        size: artifact.size,
        subject_ids,
    })
}

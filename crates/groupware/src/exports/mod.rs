//! 사원 명부 출력 요청, 상태, 내려받기. TS `apps/web/app/api/exports/route.ts`,
//! `exports/[id]/route.ts`, `exports/[id]/content/route.ts`와 `packages/server/exports/service.ts`.
//! 출력물 생성은 Worker가 한다.

mod dto;
mod service;
#[cfg(test)]
mod vectors;

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{
    ApiProblem, Config,
    audit::{self, AuditEvent, AuditOutcome},
    http,
};
use axum::{
    Json,
    body::{Body, Bytes},
    extract::{FromRef, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use dto::{ExportRequest, ExportRequestBody};
use service::{Accepted, Job};
use sqlx::PgPool;
use tokio::io::AsyncReadExt;
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::storage::FsStorage;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(request_export))
        .routes(routes!(export_job))
        .routes(routes!(export_content))
}

// `POST /api/exports`: 요청 출처 403, JSON 422, 인증, 본문(깨진 JSON 500, 계약 422), 접수 202.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(post, path = "/api/exports", tag = "exports", operation_id = "requestExport",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ExportRequestBody,
    responses((status = 202, body = Accepted), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 429, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn request_export(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<(StatusCode, Json<Accepted>), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = ExportRequest::parse(&http::read_json(request).await?)?;
    let accepted = service::request(&pool, &actor, body).await?;
    Ok((StatusCode::ACCEPTED, Json(accepted)))
}

// `GET /api/exports/{id}`: 인증 뒤 `getExportJob`.
#[utoipa::path(get, path = "/api/exports/{id}", tag = "exports", operation_id = "exportJob",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, body = Job), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn export_job(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Job>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::get(&pool, &actor, &id).await.map(Json)
}

// `GET /api/exports/{id}/content`: 인증, 내려받기 판정, 저장소 열기, `export.download STARTED` 감사(실패하면
// 연 파일을 버린다) 뒤 첨부로 내려준다.
#[utoipa::path(get, path = "/api/exports/{id}/content", tag = "exports", operation_id = "downloadExport",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, content_type = "application/octet-stream", body = Vec<u8>),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn export_content(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let file = service::authorize_download(&pool, &actor, &id).await?;
    let opened = FsStorage::new(config.file_root.clone())
        .get(&file.object_key)
        .await
        .map_err(|error| {
            tracing::error!(%error, "file storage failed");
            ApiProblem::internal()
        })?;
    let mut event = AuditEvent::new(&actor, "export.download", AuditOutcome::Started);
    event.subject_ids = file.subject_ids;
    // 감사가 실패하면 `opened`가 여기서 닫힌다(TS `body.destroy()`).
    audit::write_failure(&pool, event).await?;
    let stream = futures_util::stream::try_unfold(opened, |mut opened| async move {
        let mut buffer = vec![0; 64 * 1024];
        let read = opened.read(&mut buffer).await?;
        if read == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        buffer.truncate(read);
        Ok(Some((Bytes::from(buffer), opened)))
    });
    let extension = if file.content_type == "application/pdf" {
        "pdf"
    } else {
        "xlsx"
    };
    let content_type =
        HeaderValue::from_str(&file.content_type).map_err(|_| ApiProblem::internal())?;
    let disposition = HeaderValue::from_str(&format!(
        "attachment; filename=\"employee-list.{extension}\""
    ))
    .map_err(|_| ApiProblem::internal())?;
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_LENGTH, HeaderValue::from(file.size)),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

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
    audit::{AuditEvent, AuditOutcome},
    http,
};
use axum::{
    Json,
    extract::{FromRef, Path, Request, State},
    http::{HeaderMap, StatusCode},
    response::Response,
};
use dto::{ExportRequest, ExportRequestBody};
use service::{Accepted, Job};
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::download::{self, Attachment};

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
    let actor = context::command_actor(&pool, &config, request.headers()).await?;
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
    let mut event = AuditEvent::new(&actor, "export.download", AuditOutcome::Started);
    event.subject_ids = file.subject_ids;
    let extension = if file.content_type == "application/pdf" {
        "pdf"
    } else {
        "xlsx"
    };
    let disposition = format!("attachment; filename=\"employee-list.{extension}\"");
    download::respond(
        &pool,
        &config,
        event,
        Attachment {
            object_key: &file.object_key,
            content_type: &file.content_type,
            size: file.size,
            disposition: &disposition,
        },
    )
    .await
}

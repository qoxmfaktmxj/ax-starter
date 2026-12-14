//! HTTP 경계. TS `apps/web/app/api/projects/route.ts`와 `apps/web/app/api/approval-http.ts` `workspaceRoute`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    dto::ProjectCommand,
    service::{self, Workspace},
};

// `GET /api/projects`: 인증 뒤 쿼리스트링 전체를 `projectsWorkspace`에 넘긴다.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/projects", tag = "projects", operation_id = "projectsWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("orgId" = Option<String>, Query, format = Uuid),
        ("projectId" = Option<String>, Query, format = Uuid),
        ("page" = Option<i32>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = Workspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<Workspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/projects`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, Zod 422, 쓰기.
// 성공 본문은 만든 행이나 바꾼 작업의 `{ id }`다.
#[utoipa::path(post, path = "/api/projects", tag = "projects", operation_id = "applyProjectCommand",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ProjectCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn command(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = ProjectCommand::parse(&body)?;
    service::apply(&pool, &actor, input).await.map(Json)
}

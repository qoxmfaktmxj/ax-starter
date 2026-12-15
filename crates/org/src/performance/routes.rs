//! HTTP 경계. TS `apps/web/app/api/performance/route.ts`와 `apps/web/app/api/approval-http.ts` `workspaceRoute`.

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

use super::service::{self, PerformanceCommand, PerformanceWorkspace};

// `GET /api/performance`: 인증 뒤 쿼리스트링을 `readPerformance`에 넘긴다(cycle 422, 권한 403).
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/performance", tag = "performance", operation_id = "performanceRead",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("cycle" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = PerformanceWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PerformanceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/performance`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기(깨진 JSON은 null),
// safeParse 422(세부 없음, 감사 없음), 쓰기. 성공 본문은 `{ id }`다.
#[utoipa::path(post, path = "/api/performance", tag = "performance", operation_id = "changePerformance",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PerformanceCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = PerformanceCommand::parse(&body)?;
    service::change(&pool, &actor, input).await.map(Json)
}

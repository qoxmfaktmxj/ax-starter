//! `/api/subcontract` 외주 발주, 자재 지급, 완제품 입고.
//! TS `workspaceRoute`처럼 인증을 먼저 확인한 뒤 조회 조건이나 본문을 검사한다.
mod dto;
mod service;
#[cfg(test)]
mod vectors;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use dto::{SubcontractCommand, SubcontractCommandBody};
use serde::Serialize;
use serde_json::Value;
use service::SubcontractWorkspace;
use sqlx::PgPool;
use std::sync::Arc;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(read_subcontract, execute_subcontract))
}

#[utoipa::path(get, path = "/api/subcontract", tag = "subcontract", operation_id = "subcontractWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid),
        ("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = SubcontractWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn read_subcontract(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<SubcontractWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct SubcontractResult {
    id: Uuid,
    number: String,
}

#[utoipa::path(post, path = "/api/subcontract", tag = "subcontract", operation_id = "subcontractExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = SubcontractCommandBody,
    responses((status = 200, body = SubcontractResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn execute_subcontract(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::execute(&pool, &actor, SubcontractCommand::parse(&body)?)
        .await
        .map(Json)
}

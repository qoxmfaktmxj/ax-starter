use super::{
    dto::{ManufacturingCommand, Query},
    service,
    snapshot::{self, ManufacturingSnapshot},
};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Value;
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
    OpenApiRouter::new()
        .routes(routes!(read, execute))
        .merge(super::plan_routes::router())
}

#[utoipa::path(get, path = "/api/manufacturing", tag = "manufacturing", operation_id = "manufacturingSnapshot",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid), ("page" = Option<i64>, Query, minimum = 1, maximum = 100000)),
    responses((status = 200, body = ManufacturingSnapshot), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<ManufacturingSnapshot>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    snapshot::snapshot(&pool, &actor, Query::parse(query.as_deref())?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct ManufacturingResult {
    id: Uuid,
}

#[utoipa::path(post, path = "/api/manufacturing", tag = "manufacturing", operation_id = "manufacturingExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ManufacturingCommand,
    responses((status = 200, body = ManufacturingResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn execute(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::execute(&pool, &actor, ManufacturingCommand::parse(&body)?)
        .await
        .map(Json)
}

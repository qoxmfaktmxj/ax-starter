use std::sync::Arc;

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
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use super::{
    dto::{InventoryValuationCommand, selection},
    read::{self, InventoryValuationSnapshot},
    service,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(snapshot, open))
}

#[utoipa::path(get, path = "/api/manufacturing/valuation", tag = "manufacturing", operation_id = "manufacturingReadValuation",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid), ("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = InventoryValuationSnapshot), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn snapshot(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<InventoryValuationSnapshot>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let (org, page) = selection(query.as_deref())?;
    read::read(&pool, &actor, org.as_deref(), page)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct InventoryValuationResult {
    id: Uuid,
}

#[utoipa::path(post, path = "/api/manufacturing/valuation", tag = "manufacturing", operation_id = "manufacturingOpenValuation",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = InventoryValuationCommand,
    responses((status = 200, body = InventoryValuationResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn open(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::open_inventory_valuation(&pool, &actor, &body)
        .await
        .map(Json)
}

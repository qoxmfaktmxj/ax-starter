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

use super::{
    dto::{Query, RetirementCommand},
    read::{self, RetirementOverview},
    service,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(overview, change))
}

#[utoipa::path(get, path = "/api/retirement", tag = "retirement", operation_id = "retirementOverview",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("employee" = Option<String>, Query, max_length = 80), ("caseId" = Option<String>, Query, format = Uuid),
           ("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = RetirementOverview), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn overview(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<RetirementOverview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::overview(&pool, &actor, Query::parse(query.as_deref())?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct RetirementResult {
    id: Uuid,
}

#[utoipa::path(post, path = "/api/retirement", tag = "retirement", operation_id = "retirementChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = RetirementCommand,
    responses((status = 200, body = RetirementResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::change(&pool, &actor, RetirementCommand::parse(&body)?)
        .await
        .map(Json)
}

use super::{
    dto::{LeaveExpiryBasisList, LeavePromotionCommand, LeavePromotionWorkspace},
    read, service,
};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http, time::Clock};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;
use std::sync::Arc;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(get, post))
        .routes(routes!(expiry))
}

#[utoipa::path(get, path = "/api/leave/promotion", tag = "leave", operation_id = "leavePromotionRead",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("view" = Option<String>, Query), ("stage" = Option<String>, Query)),
    responses((status = 200, body = LeavePromotionWorkspace), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<LeavePromotionWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::read(&pool, &actor, query.as_deref(), Clock::Db)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/leave/promotion/expiry", tag = "leave", operation_id = "leavePromotionExpiry",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("view" = Option<String>, Query), ("employeeId" = Option<String>, Query, format=Uuid),
            ("from" = String, Query, format=Date),("to" = String, Query, format=Date)),
    responses((status = 200, body = LeaveExpiryBasisList), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn expiry(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<LeaveExpiryBasisList>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::expiry(&pool, &actor, query.as_deref(), Clock::Db)
        .await
        .map(Json)
}

#[derive(serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct LeavePromotionResult {
    #[schema(format = Uuid)]
    id: String,
    #[schema(nullable = false)]
    row_version: Option<i32>,
    #[schema(format=DateTime,nullable=false)]
    read_at: Option<String>,
}

#[utoipa::path(post, path = "/api/leave/promotion", tag = "leave", operation_id = "leavePromotionChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = LeavePromotionCommand,
    responses((status = 200, body = LeavePromotionResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn post(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::change(&pool, &actor, &body, Clock::Db)
        .await
        .map(Json)
}

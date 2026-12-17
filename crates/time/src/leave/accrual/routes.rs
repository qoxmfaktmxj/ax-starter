use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http};
use ax_rules::leave_accrual::{AccrualResult, Kind};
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
    dto::{ApplyCommand, Query, ReviewCommand},
    read::{LeaveAccrualWorkspace, workspace},
    write,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(read))
        .routes(routes!(review))
        .routes(routes!(apply))
}

#[utoipa::path(get, path = "/api/leave/accrual", tag = "leave", operation_id = "leaveAccrualWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("view" = Option<String>, Query, pattern = "^(self|manage)$"),
        ("employeeId" = Option<String>, Query, format = Uuid),
        ("policyId" = Option<String>, Query, format = Uuid),
        ("kind" = Option<Kind>, Query),
        ("cycle" = Option<i32>, Query, minimum = 1, maximum = 100)),
    responses((status = 200, body = LeaveAccrualWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<LeaveAccrualWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    workspace(&pool, &actor, Query::parse(query.as_deref())?)
        .await
        .map(Json)
}

async fn command_body(
    pool: &PgPool,
    config: &Config,
    request: Request,
) -> Result<(Actor, Value), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    Ok((actor, http::read_json_or_null(request).await?))
}

#[derive(Serialize, ToSchema)]
struct LeaveAccrualReviewResult {
    id: Uuid,
    version: String,
    result: AccrualResult,
}

#[utoipa::path(post, path = "/api/leave/accrual/review", tag = "leave", operation_id = "leaveAccrualReview",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ReviewCommand,
    responses((status = 200, body = LeaveAccrualReviewResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn review(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = command_body(&pool, &config, request).await?;
    write::review(&pool, &actor, ReviewCommand::parse(body)?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct LeaveAccrualApplyResult {
    id: Uuid,
}

#[utoipa::path(post, path = "/api/leave/accrual/apply", tag = "leave", operation_id = "leaveAccrualApply",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ApplyCommand,
    responses((status = 200, body = LeaveAccrualApplyResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn apply(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = command_body(&pool, &config, request).await?;
    write::apply(&pool, &actor, ApplyCommand::parse(&body)?)
        .await
        .map(Json)
}

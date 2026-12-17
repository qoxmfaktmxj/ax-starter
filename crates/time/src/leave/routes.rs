use super::{LeaveCommand, LeaveOverview, LeaveQuery, change_leave, get_leave_overview};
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
        .merge(super::accrual::router())
        .merge(super::promotion::router())
}

#[utoipa::path(get, path = "/api/leave", tag = "leave", operation_id = "leaveOverview",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("year" = Option<i32>, Query),
        ("employee" = Option<String>, Query),
        ("employeeId" = Option<String>, Query, format = Uuid),
        ("view" = Option<String>, Query)),
    responses((status = 200, body = LeaveOverview), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<LeaveOverview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let query = LeaveQuery::parse(query.as_deref())?;
    get_leave_overview(&pool, &actor, query, Clock::Db)
        .await
        .map(Json)
}

#[derive(serde::Serialize, ToSchema)]
struct LeaveResult {
    #[schema(format = Uuid)]
    id: String,
}

#[utoipa::path(post, path = "/api/leave", tag = "leave", operation_id = "leaveChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = LeaveCommand,
    responses((status = 200, body = LeaveResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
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
    let cmd = LeaveCommand::parse(&body)?;
    change_leave(&pool, &actor, cmd, Clock::Db).await.map(Json)
}

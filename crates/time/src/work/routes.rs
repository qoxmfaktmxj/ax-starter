use super::{
    change,
    dto::WorkCommand,
    read::{self, WorkSheet},
};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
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
    OpenApiRouter::new().routes(routes!(get, post))
}

#[utoipa::path(get, path = "/api/attendance/work", tag = "attendance", operation_id = "attendanceReadWork",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("employeeNo" = Option<String>, Query),
        ("date" = Option<String>, Query, format = Date)),
    responses((status = 200, body = WorkSheet), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<WorkSheet>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let employee_no = http::search_param(query.as_deref(), "employeeNo");
    let date = http::search_param(query.as_deref(), "date");
    read::read(&pool, &actor, employee_no.as_deref(), date.as_deref())
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct WorkResult {
    ok: bool,
}

#[utoipa::path(post, path = "/api/attendance/work", tag = "attendance", operation_id = "attendanceChangeWork",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = WorkCommand,
    responses((status = 200, body = WorkResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn post(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<WorkResult>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let cmd = WorkCommand::parse(&body)?;
    change::change(&pool, &actor, cmd).await?;
    Ok(Json(WorkResult { ok: true }))
}

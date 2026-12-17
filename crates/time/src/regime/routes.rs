//! 근로시간제 조회, 배정, 정산 확정. 인증 후 업무 입력을 검증한다.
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

use super::{
    dto::{AssignCommand, CloseCommand, WorkRegimeWorkspace},
    service,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(read, assign))
        .routes(routes!(close))
}

#[utoipa::path(get, path = "/api/attendance/regimes", tag = "attendance", operation_id = "attendanceReadRegimes",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("employeeNo" = Option<String>, Query), ("date" = Option<String>, Query, format = Date)),
    responses((status = 200, body = WorkRegimeWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<WorkRegimeWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let employee_no = http::search_param(query.as_deref(), "employeeNo");
    let date = http::search_param(query.as_deref(), "date");
    service::read(&pool, &actor, employee_no.as_deref(), date.as_deref())
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct WorkRegimeResult {
    #[schema(format = Uuid)]
    id: String,
}

#[utoipa::path(post, path = "/api/attendance/regimes", tag = "attendance", operation_id = "attendanceAssignRegime",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = AssignCommand,
    responses((status = 200, body = WorkRegimeResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn assign(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::assign(&pool, &actor, AssignCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/attendance/regimes/settlements", tag = "attendance", operation_id = "attendanceCloseRegime",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = CloseCommand,
    responses((status = 200, body = WorkRegimeResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn close(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::close(&pool, &actor, CloseCommand::parse(&body)?)
        .await
        .map(Json)
}

use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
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
use uuid::Uuid;

use super::{
    dto::{PayrollRegister, PayrollView},
    input::PayrollCommand,
    read, register,
    routes::post_body,
    write,
};

pub(super) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(get, post))
        .routes(routes!(get_register))
}

#[utoipa::path(get,path="/api/payroll",tag="payroll",operation_id="payrollRead",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("mode" = String, Query),("month" = String, Query),("employeeNo" = Option<String>, Query)),
    responses((status=200,body=PayrollView),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PayrollView>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::read(&pool, &actor, query.as_deref()).await.map(Json)
}

#[utoipa::path(get,path="/api/payroll/register",tag="payroll",operation_id="payrollRegister",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("month" = String, Query),("orgId" = Option<String>, Query, format = Uuid),
        ("page"=Option<i32>,Query,minimum=1,maximum=1000),("closedOnly"=Option<String>, Query)),
    responses((status=200,body=PayrollRegister),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get_register(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PayrollRegister>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    register::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[derive(serde::Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct PayrollResult {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    finalized_ids: Option<Vec<Uuid>>,
}

#[utoipa::path(post,path="/api/payroll",tag="payroll",operation_id="payrollChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body=PayrollCommand,
    responses((status=200,body=PayrollResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn post(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request).await?;
    write::change(&pool, &actor, PayrollCommand::parse(&body)?)
        .await
        .map(Json)
}

use std::sync::Arc;

use super::{
    dto::{PayrollTaxProfileCommand, PayrollTaxProfileOverview, TaxProfileQuery},
    service,
};
use crate::payroll::profile::PayrollProfileResult;
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(get, post))
}

#[utoipa::path(get, path = "/api/payroll/tax-profiles", tag = "payroll", operation_id = "payrollTaxProfileOverview",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("employeeId" = String, Query, format = Uuid),
        ("asOf" = Option<String>, Query, format = Date)),
    responses((status = 200, body = PayrollTaxProfileOverview), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PayrollTaxProfileOverview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let query = TaxProfileQuery::parse(query.as_deref())?;
    service::read(&pool, &actor, query).await.map(Json)
}

#[utoipa::path(post, path = "/api/payroll/tax-profiles", tag = "payroll", operation_id = "payrollTaxProfileChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PayrollTaxProfileCommand,
    responses((status = 200, body = PayrollProfileResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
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
    let raw = http::read_json_or_null(request).await?;
    let cmd = PayrollTaxProfileCommand::parse(&raw)?;
    service::change(&pool, &actor, cmd).await.map(Json)
}

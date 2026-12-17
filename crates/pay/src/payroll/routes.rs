use super::{
    insurance_estimate,
    pay_schedule::{self, PayScheduleCommand, PayScheduleView},
    withholding::{self, WithholdingQuery, WithholdingQuote},
};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http};
use ax_rules::social_insurance::{SocialInsuranceEstimate, SocialInsuranceEstimateInput};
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
        .merge(super::payout::router())
        .merge(super::run_routes::router())
        .routes(routes!(schedules, change_schedule))
        .routes(routes!(withholding_quote))
        .routes(routes!(estimate_insurance))
}

#[utoipa::path(get, path = "/api/payroll/schedules", tag = "payroll", operation_id = "payrollSchedules",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId"=Option<String>, Query, format = Uuid),("month"=Option<String>,Query)),
    responses((status = 200, body = PayScheduleView),(status = 401, body = ApiProblem),(status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem),(status = 422, body = ApiProblem),(status = 500, body = ApiProblem)))]
async fn schedules(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PayScheduleView>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    pay_schedule::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

pub(super) async fn post_body(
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

#[derive(serde::Serialize, ToSchema)]
struct PayScheduleResult {
    id: uuid::Uuid,
}

#[utoipa::path(post, path = "/api/payroll/schedules", tag = "payroll", operation_id = "payrollChangeSchedule",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PayScheduleCommand,
    responses((status = 200, body = PayScheduleResult),(status = 401, body = ApiProblem),(status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem),(status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem),(status = 422, body = ApiProblem),(status = 500, body = ApiProblem)))]
async fn change_schedule(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request).await?;
    pay_schedule::change(&pool, &actor, &body).await.map(Json)
}

#[utoipa::path(post, path = "/api/payroll/withholding", tag = "payroll", operation_id = "payrollWithholdingQuote",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = WithholdingQuery,
    responses((status = 200, body = WithholdingQuote),(status = 401, body = ApiProblem),(status = 403, body = ApiProblem),
        (status = 413, body = ApiProblem),(status = 422, body = ApiProblem),(status = 500, body = ApiProblem)))]
async fn withholding_quote(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<WithholdingQuote>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request).await?;
    withholding::read(&pool, &actor, &body).await.map(Json)
}

#[utoipa::path(post, path = "/api/payroll/insurance-estimate", tag = "payroll", operation_id = "payrollEstimateInsurance",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = SocialInsuranceEstimateInput,
    responses((status = 200, body = SocialInsuranceEstimate),(status = 401, body = ApiProblem),(status = 403, body = ApiProblem),
        (status = 413, body = ApiProblem),(status = 422, body = ApiProblem),(status = 500, body = ApiProblem)))]
async fn estimate_insurance(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<SocialInsuranceEstimate>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request).await?;
    insurance_estimate::read(&pool, &actor, &body)
        .await
        .map(Json)
}

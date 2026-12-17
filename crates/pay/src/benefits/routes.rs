use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http, validate::is_uuid};
use axum::{
    Json,
    extract::{FromRef, Path, RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

use super::{dto::*, read, service};

pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(get, submit))
        .routes(routes!(save))
        .routes(routes!(decide))
        .routes(routes!(withdraw))
}

#[utoipa::path(get, path = "/api/benefits", tag = "benefits", operation_id = "benefitsWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("historyPage" = Option<i32>, Query), ("inboxPage" = Option<i32>, Query)),
    responses((status = 200, body = BenefitsWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<BenefitsWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

async fn post_body(
    pool: &PgPool,
    config: &Config,
    request: Request,
    id: Option<&str>,
) -> Result<(Actor, Value), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    if id.is_some_and(|id| !is_uuid(id)) {
        return Err(ApiProblem::not_found("신청서를 찾을 수 없습니다."));
    }
    Ok((actor, http::read_json_or_null(request).await?))
}

#[utoipa::path(post, path = "/api/benefits", tag = "benefits", operation_id = "benefitsSubmit",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = BenefitRequestCommand,
    responses((status = 200, body = BenefitResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn submit(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<BenefitResult>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, None).await?;
    service::submit(&pool, &actor, BenefitRequestCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/benefits/policies", tag = "benefits", operation_id = "benefitsSavePolicy",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = BenefitPolicyCommand,
    responses((status = 200, body = BenefitResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn save(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<BenefitResult>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, None).await?;
    service::save(&pool, &actor, BenefitPolicyCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/benefits/{id}/decision", tag = "benefits", operation_id = "benefitsDecide",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = BenefitDecisionCommand,
    responses((status = 200, body = BenefitResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn decide(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<BenefitResult>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, Some(&id)).await?;
    service::decide(&pool, &actor, &id, BenefitDecisionCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/benefits/{id}/withdraw", tag = "benefits", operation_id = "benefitsWithdraw",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = BenefitWithdrawCommand,
    responses((status = 200, body = BenefitResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn withdraw(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<BenefitResult>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, Some(&id)).await?;
    service::withdraw(&pool, &actor, &id, BenefitWithdrawCommand::parse(&body)?)
        .await
        .map(Json)
}

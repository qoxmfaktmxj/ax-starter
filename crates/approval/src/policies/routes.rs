use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http};
use axum::{
    Json,
    extract::{FromRef, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use super::{
    dto::{PreviewPolicy, PublishPolicy},
    service::{self, PolicyDirectory, PolicyPreviewStep},
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(directory, publish))
        .routes(routes!(preview))
}

#[utoipa::path(get, path = "/api/approval-policies", tag = "approval-policies", operation_id = "approvalPoliciesDirectory",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = PolicyDirectory), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn directory(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<PolicyDirectory>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::directory(&pool, &actor).await.map(Json)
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
struct PublishedPolicy {
    id: Uuid,
    revision: i32,
}

#[utoipa::path(post, path = "/api/approval-policies", tag = "approval-policies", operation_id = "approvalPoliciesPublish",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PublishPolicy,
    responses((status = 200, body = PublishedPolicy), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn publish(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = command_body(&pool, &config, request).await?;
    service::publish(&pool, &actor, PublishPolicy::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/approval-policies/preview", tag = "approval-policies", operation_id = "approvalPoliciesPreview",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PreviewPolicy,
    responses((status = 200, body = [PolicyPreviewStep]), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn preview(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Vec<PolicyPreviewStep>>, ApiProblem> {
    let (actor, body) = command_body(&pool, &config, request).await?;
    service::preview(&pool, &actor, PreviewPolicy::parse(&body)?)
        .await
        .map(Json)
}

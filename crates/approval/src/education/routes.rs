use super::{dto::*, service, snapshot::not_found, submit};
use crate::approvals::ApprovalResult;
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http, validate::is_uuid};
use axum::{
    Json,
    extract::{FromRef, Path, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;
use std::sync::Arc;
use utoipa_axum::{router::OpenApiRouter, routes};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(inbox, save))
        .routes(routes!(detail))
        .routes(routes!(review))
        .routes(routes!(submit_request))
}

#[utoipa::path(get, path = "/api/requests", tag = "education", operation_id = "educationInbox",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = EducationInbox), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn inbox(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<EducationInbox>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::inbox(&pool, &actor).await.map(Json)
}

#[utoipa::path(post, path = "/api/requests", tag = "education", operation_id = "educationSave",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = EducationRequestSave,
    responses((status = 200, body = SavedEducationDraft), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn save(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let raw = http::read_json_or_null(request).await?;
    service::save(&pool, &actor, &raw).await.map(Json)
}

#[utoipa::path(get, path = "/api/requests/{id}", tag = "education", operation_id = "educationDetail",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status = 200, body = EducationDraft), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn detail(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<EducationDraft>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::detail(&pool, &actor, &id).await.map(Json)
}

#[utoipa::path(get, path = "/api/requests/{id}/review", tag = "education", operation_id = "educationReview",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status = 200, body = EducationReview), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn review(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<EducationReview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    if !is_uuid(&id) {
        return Err(not_found());
    }
    submit::review(&pool, &actor, &id).await.map(Json)
}

#[utoipa::path(post, path = "/api/requests/{id}/submit", tag = "education", operation_id = "educationSubmit",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = EducationSubmitCommand,
    responses((status = 200, body = ApprovalResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn submit_request(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    if !is_uuid(&id) {
        return Err(not_found());
    }
    let raw = http::read_json_or_null(request).await?;
    submit::submit(&pool, &actor, &id, EducationSubmitCommand::parse(&raw)?)
        .await
        .map(Json)
}

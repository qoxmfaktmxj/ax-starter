use super::{
    dto::SeveranceCommand,
    read::{self, SeveranceWorkspace},
    service,
};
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
use std::sync::Arc;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(workspace, change))
}

#[utoipa::path(get, path = "/api/severance", tag = "severance", operation_id = "severanceWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("caseId" = Option<String>, Query, format = Uuid), ("q" = Option<String>, Query, max_length = 80),
           ("page" = Option<i64>, Query, minimum = 1)),
    responses((status = 200, body = SeveranceWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<SeveranceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct SeveranceChangeResult {
    id: Uuid,
    row_version: i32,
}

#[utoipa::path(post, path = "/api/severance", tag = "severance", operation_id = "severanceChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = SeveranceCommand,
    responses((status = 200, body = SeveranceChangeResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::change(&pool, &actor, SeveranceCommand::parse(body)?)
        .await
        .map(Json)
}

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
use uuid::Uuid;

use super::{
    dto::MaintenanceCommand,
    read::{self, MaintenanceWorkspace},
    service,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(workspace, execute))
}

#[utoipa::path(get, path = "/api/maintenance", tag = "maintenance", operation_id = "maintenanceWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = MaintenanceWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MaintenanceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = http::uuid_param(query.as_deref(), "orgId")?;
    read::workspace(&pool, &actor, org.as_deref())
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
struct MaintenanceResult {
    id: Uuid,
}

#[utoipa::path(post, path = "/api/maintenance", tag = "maintenance", operation_id = "maintenanceExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = MaintenanceCommand,
    responses((status = 200, body = MaintenanceResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn execute(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = context::command_body(&pool, &config, request).await?;
    service::execute(&pool, &actor, MaintenanceCommand::parse(&body)?)
        .await
        .map(Json)
}

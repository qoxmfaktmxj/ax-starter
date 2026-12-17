use super::{
    dto::{AssetCommand, AssetView, page},
    read, service,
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
    OpenApiRouter::new().routes(routes!(get, post))
}

#[utoipa::path(get,path="/api/assets",tag="assets",operation_id="assetsView",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page"=Option<i64>,Query,minimum=1,maximum=100000)),
    responses((status=200,body=AssetView),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<AssetView>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::view(&pool, &actor, page(query.as_deref())?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct AssetResult {
    id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    journal_id: Option<Uuid>,
}

#[utoipa::path(post,path="/api/assets",tag="assets",operation_id="assetsChange",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body=AssetCommand,
    responses((status=200,body=AssetResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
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
    service::change(&pool, &actor, AssetCommand::parse(&raw)?)
        .await
        .map(Json)
}

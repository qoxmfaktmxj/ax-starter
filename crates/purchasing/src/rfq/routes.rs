use super::{dto::*, read, service};
use crate::{receipt_page, routes::post_body, service::not_found};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, validate::is_uuid};
use axum::{
    Json,
    extract::{FromRef, Path, RawQuery, Request, State},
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
    OpenApiRouter::new()
        .routes(routes!(get, post))
        .routes(routes!(detail, change))
}

#[utoipa::path(get, path="/api/purchase-rfqs", tag="purchasing", operation_id="purchaseRfqWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page"=Option<i32>,Query,minimum=1,maximum=100000)),
    responses((status=200,body=RfqWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<RfqWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::workspace(&pool, &actor, receipt_page(query.as_deref())?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct RfqCreated {
    id: Uuid,
    number: String,
}

#[utoipa::path(post, path="/api/purchase-rfqs", tag="purchasing", operation_id="purchaseRfqCreate",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body=RfqCreate,
    responses((status=200,body=RfqCreated),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn post(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, None).await?;
    service::create(&pool, &actor, RfqCreate::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(get,path="/api/purchase-rfqs/{id}",tag="purchasing",operation_id="purchaseRfqDetail",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status=200,body=RfqDetail),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn detail(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<RfqDetail>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    if !is_uuid(&id) {
        return Err(not_found());
    }
    read::detail(&pool, &actor, &id).await.map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct RfqChangeResult {
    id: Uuid,
    row_version: i32,
    #[schema(required = true)]
    order_id: Option<Uuid>,
}

#[utoipa::path(post,path="/api/purchase-rfqs/{id}",tag="purchasing",operation_id="purchaseRfqChange",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),request_body=RfqCommand,
    responses((status=200,body=RfqChangeResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request, Some(&id)).await?;
    service::change(&pool, &actor, &id, RfqCommand::parse(&raw)?)
        .await
        .map(Json)
}

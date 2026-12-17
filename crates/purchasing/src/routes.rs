use crate::{
    dto::*,
    fulfillment,
    orders::{self, OrderSource, OrderWorkspace, PurchaseOrder},
    receipt_page, receipts, service,
};
use ax_approval::{approvals::ApprovalResult, education::SubmitCommand};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http, validate::is_uuid};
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

pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(workspace, save))
        .routes(routes!(review))
        .routes(routes!(submit))
        .routes(routes!(source, order))
        .routes(routes!(fulfill))
        .routes(routes!(orders_page))
        .routes(routes!(receipts::list))
        .merge(crate::rfq::router())
        .merge(crate::returns::router())
}

pub(crate) async fn post_body(
    pool: &PgPool,
    config: &Config,
    request: Request,
    id: Option<&str>,
) -> Result<(Actor, Value), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    if id.is_some_and(|v| !is_uuid(v)) {
        return Err(service::not_found());
    }
    Ok((actor, http::read_json_or_null(request).await?))
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct PurchaseDraftResult {
    id: Uuid,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
struct FulfillmentResult {
    id: Uuid,
}

#[utoipa::path(get, path="/api/purchase-requests", tag="purchasing", operation_id="purchaseWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status=200,body=PurchaseWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=500,body=ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<PurchaseWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace(&pool, &actor).await.map(Json)
}

#[utoipa::path(post, path="/api/purchase-requests", tag="purchasing", operation_id="purchaseSave",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PurchaseSave,
    responses((status=200,body=PurchaseDraftResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn save(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request, None).await?;
    service::save(&pool, &actor, PurchaseSave::parse(&raw)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path="/api/purchase-requests/{id}/review", tag="purchasing", operation_id="purchaseReview",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status=200,body=PurchaseReview),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=422,body=ApiProblem),
        (status=500,body=ApiProblem)))]
async fn review(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<PurchaseReview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    if !is_uuid(&id) {
        return Err(service::not_found());
    }
    service::review(&pool, &actor, &id).await.map(Json)
}

#[utoipa::path(post, path="/api/purchase-requests/{id}/submit", tag="purchasing", operation_id="purchaseSubmit",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = SubmitCommand,
    responses((status=200,body=ApprovalResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn submit(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request, Some(&id)).await?;
    service::submit(&pool, &actor, &id, SubmitCommand::parse(&raw)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path="/api/purchase-requests/{id}/orders", tag="purchasing", operation_id="purchaseOrderSource",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status=200,body=OrderSource),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn source(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<OrderSource>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    if !is_uuid(&id) {
        return Err(service::not_found());
    }
    orders::source(&pool, &actor, &id).await.map(Json)
}

#[utoipa::path(post, path="/api/purchase-requests/{id}/orders", tag="purchasing", operation_id="purchaseOrderCreate",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = OrderCommand,
    responses((status=200,body=PurchaseOrder),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn order(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request, Some(&id)).await?;
    orders::create(&pool, &actor, &id, OrderCommand::parse(&raw)?)
        .await
        .map(Json)
}

#[utoipa::path(post, path="/api/purchase-requests/{id}/fulfillment", tag="purchasing", operation_id="purchaseOrderFulfill",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    request_body = FulfillmentCommand,
    responses((status=200,body=FulfillmentResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn fulfill(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request, Some(&id)).await?;
    fulfillment::fulfill(&pool, &actor, &id, FulfillmentCommand::parse(&raw)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path="/api/purchase-orders", tag="purchasing", operation_id="purchaseOrders",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page"=Option<i32>,Query,minimum=1,maximum=100000)),
    responses((status=200,body=OrderWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn orders_page(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Result<Json<OrderWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    orders::workspace(&pool, &actor, receipt_page(query.as_deref())?)
        .await
        .map(Json)
}

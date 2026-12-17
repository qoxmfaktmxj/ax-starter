use crate::{
    dto::SalesCommand,
    returns::SalesReturnWorkspace,
    service::{self, SalesWorkspace},
    tax_dto::TaxCommand,
    tax_invoices::{self, SalesTaxInvoiceWorkspace},
};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config, actor::Actor, http};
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

pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(workspace, command))
        .routes(routes!(returns))
        .routes(routes!(tax_workspace, tax_command))
}

async fn post_body(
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
struct SalesResult {
    id: Uuid,
    number: String,
}

#[utoipa::path(get, path="/api/sales", tag="sales", operation_id="salesWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId"=Option<String>,Query,format=Uuid),("page"=Option<i32>,Query,minimum=1,maximum=10000),
        ("opportunity"=Option<String>,Query,pattern="^(ALL|OPEN|LOST|QUOTED)$")),
    responses((status=200,body=SalesWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<SalesWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path="/api/sales", tag="sales", operation_id="salesCommand",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Value,
    responses((status=200,body=SalesResult),(status=400,body=ApiProblem),(status=401,body=ApiProblem),
        (status=403,body=ApiProblem),(status=404,body=ApiProblem),(status=409,body=ApiProblem),
        (status=413,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn command(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request).await?;
    service::apply_command(&pool, &actor, SalesCommand::parse(&raw)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path="/api/sales/returns", tag="sales", operation_id="salesReturnWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId"=String,Query,format=Uuid),("deliveryId"=String,Query,format=Uuid)),
    responses((status=200,body=SalesReturnWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn returns(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<SalesReturnWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::return_workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(get, path="/api/sales/tax-invoices", tag="sales", operation_id="salesTaxInvoiceWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId"=Option<String>,Query,format=Uuid),("page"=Option<i32>,Query,minimum=1,maximum=10000),
        ("mismatch"=Option<String>,Query,pattern="^1$")),
    responses((status=200,body=SalesTaxInvoiceWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn tax_workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<SalesTaxInvoiceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    tax_invoices::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path="/api/sales/tax-invoices", tag="sales", operation_id="salesTaxInvoiceCommand",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Value,
    responses((status=200,body=SalesResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn tax_command(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, raw) = post_body(&pool, &config, request).await?;
    tax_invoices::apply_command(&pool, &actor, TaxCommand::parse(&raw)?)
        .await
        .map(Json)
}

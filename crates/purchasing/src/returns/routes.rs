use super::{dto::*, read, service};
use crate::{receipt_page, routes::post_body};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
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

#[utoipa::path(get, path="/api/purchase-returns", tag="purchasing", operation_id="purchaseReturnWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page"=Option<i32>,Query,minimum=1,maximum=100000)),
    responses((status=200,body=PurchaseReturnWorkspace),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PurchaseReturnWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    read::workspace(&pool, &actor, receipt_page(query.as_deref())?)
        .await
        .map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct PurchaseReturnResult {
    id: Uuid,
    number: String,
    #[schema(required = true)]
    debit_note_id: Option<Uuid>,
}

#[utoipa::path(post, path="/api/purchase-returns", tag="purchasing", operation_id="purchaseReturnCreate",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body=PurchaseReturnCommand,
    responses((status=200,body=PurchaseReturnResult),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=409,body=ApiProblem),(status=413,body=ApiProblem),
        (status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn post(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = post_body(&pool, &config, request, None).await?;
    service::post(&pool, &actor, PurchaseReturnCommand::parse(&body)?)
        .await
        .map(Json)
}

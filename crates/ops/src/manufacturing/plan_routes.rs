//! `/api/manufacturing/plans`, `/api/manufacturing/lots`, `/api/manufacturing/lots/options`.
//! TS `workspaceRoute`처럼 인증을 먼저 확인한 뒤 조회 조건이나 본문을 검사한다.
use super::{
    lot::{self, InventoryLotWorkspace, LotOptions},
    lot_dto::{LotCommand, options_query, workspace_query},
    nc_dto::{NonconformanceCommand, NonconformanceCommandBody},
    nonconformance::{self, NonconformanceWorkspace},
    plan_dto::{PlanningCommand, PlanningCommandBody, org_query},
    planning::{self, PlanningRegister},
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
    OpenApiRouter::new()
        .routes(routes!(read_plans, execute_plan))
        .routes(routes!(read_lots, open_lot))
        .routes(routes!(read_lot_options))
        .routes(routes!(read_nonconformances, execute_nonconformance))
}

async fn body(
    pool: &PgPool,
    config: &Config,
    request: Request,
) -> Result<(ax_kernel::actor::Actor, Value), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    let body = http::read_json_or_null(request).await?;
    Ok((actor, body))
}

#[utoipa::path(get, path = "/api/manufacturing/plans", tag = "manufacturing", operation_id = "manufacturingPlans",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = String, Query, format = Uuid)),
    responses((status = 200, body = PlanningRegister), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_plans(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PlanningRegister>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = org_query(query.as_deref())?;
    planning::read(&pool, &actor, &org).await.map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct PlanResult {
    id: Uuid,
    #[schema(nullable = false)]
    work_order_ids: Option<Vec<Uuid>>,
}

#[utoipa::path(post, path = "/api/manufacturing/plans", tag = "manufacturing", operation_id = "manufacturingPlanExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PlanningCommandBody,
    responses((status = 200, body = PlanResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn execute_plan(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = body(&pool, &config, request).await?;
    planning::execute(&pool, &actor, PlanningCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/manufacturing/lots", tag = "manufacturing", operation_id = "manufacturingLots",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid), ("lotId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = InventoryLotWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn read_lots(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<InventoryLotWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let (org, lot) = workspace_query(query.as_deref())?;
    lot::workspace(&pool, &actor, org, lot).await.map(Json)
}

#[derive(Serialize, ToSchema)]
struct LotResult {
    #[schema(format = Uuid)]
    id: String,
}

#[utoipa::path(post, path = "/api/manufacturing/lots", tag = "manufacturing", operation_id = "manufacturingLotOpen",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = LotCommand,
    responses((status = 200, body = LotResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn open_lot(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = body(&pool, &config, request).await?;
    lot::open(&pool, &actor, LotCommand::parse(&body)?)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/manufacturing/lots/options", tag = "manufacturing", operation_id = "manufacturingLotOptions",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("purpose" = Option<String>, Query, pattern = "^(manufacturing|sales|subcontractSend|subcontractReceive)$"),
        ("orgId" = String, Query, format = Uuid), ("sourceId" = Option<String>, Query, format = Uuid),
        ("warehouseId" = Option<String>, Query, format = Uuid), ("itemIds" = Option<String>, Query),
        ("orderId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = LotOptions), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn read_lot_options(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<LotOptions>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let (org, source) = options_query(query.as_deref())?;
    lot::read_options(&pool, &actor, &org, source)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/manufacturing/nonconformances", tag = "manufacturing", operation_id = "manufacturingNonconformances",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = NonconformanceWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_nonconformances(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<NonconformanceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = super::nc_dto::org_query(query.as_deref())?;
    nonconformance::read(&pool, &actor, org).await.map(Json)
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct NonconformanceResult {
    id: Uuid,
    #[schema(nullable = true)]
    entry_id: Option<Uuid>,
    #[schema(nullable = false)]
    inspection_id: Option<Uuid>,
    #[schema(nullable = true)]
    nonconformance_id: Option<Uuid>,
}

#[utoipa::path(post, path = "/api/manufacturing/nonconformances", tag = "manufacturing", operation_id = "manufacturingNonconformanceExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = NonconformanceCommandBody,
    responses((status = 200, body = NonconformanceResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn execute_nonconformance(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = body(&pool, &config, request).await?;
    nonconformance::execute(&pool, &actor, NonconformanceCommand::parse(&body)?)
        .await
        .map(Json)
}

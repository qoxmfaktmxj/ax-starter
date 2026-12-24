//! `/api/mes/masters`, `/api/mes/orders`, `/api/mes/performance`, `/api/mes/terminal`.
//! 인증을 먼저 확인한 뒤 조회 조건이나 본문을 검사한다.
use ax_auth::context;
use ax_kernel::{
    ApiProblem, Config,
    actor::Permission,
    http,
    validate::{Fields, js_number, parse_id},
};
use axum::{
    Json,
    extract::{FromRef, Path, RawQuery, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::PgPool;
use std::sync::Arc;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use super::{
    dto::{self, Command, MasterAction, OrderAction, Work},
    execute,
    masters::{self, MesMasters},
    orders::{self, MesEvent, MesOrders},
    performance::{self, MesPerformance},
    terminal::{self, MesTerminal},
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(read_masters, save_master))
        .routes(routes!(read_orders, execute_order))
        .routes(routes!(read_events))
        .routes(routes!(read_performance))
        .routes(routes!(read_terminal, execute_work))
}

#[derive(Serialize, ToSchema)]
struct MesResult {
    id: Uuid,
}

#[utoipa::path(get, path = "/api/mes/masters", tag = "mes", operation_id = "mesMasters",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = MesMasters), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_masters(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MesMasters>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = http::uuid_param(query.as_deref(), "orgId")?;
    masters::read(&pool, &actor, org.as_deref()).await.map(Json)
}

#[utoipa::path(post, path = "/api/mes/masters", tag = "mes", operation_id = "mesMasterSave",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Command<MasterAction>,
    responses((status = 200, body = MesResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn save_master(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = context::command_body(&pool, &config, request).await?;
    let command = dto::master_command(&body)?;
    execute(&pool, &actor, Permission::ManufacturingManage, command)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/mes/orders", tag = "mes", operation_id = "mesOrders",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = MesOrders), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_orders(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MesOrders>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = http::uuid_param(query.as_deref(), "orgId")?;
    orders::read(&pool, &actor, org.as_deref()).await.map(Json)
}

#[utoipa::path(post, path = "/api/mes/orders", tag = "mes", operation_id = "mesOrderExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Command<OrderAction>,
    responses((status = 200, body = MesResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn execute_order(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = context::command_body(&pool, &config, request).await?;
    let command = dto::order_command(&body)?;
    execute(&pool, &actor, Permission::ManufacturingManage, command)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/mes/orders/{id}", tag = "mes", operation_id = "mesOrderEvents",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status = 200, body = Vec<MesEvent>), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_events(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<MesEvent>>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    orders::events(&pool, &actor, &id).await.map(Json)
}

#[utoipa::path(get, path = "/api/mes/performance", tag = "mes", operation_id = "mesPerformance",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid),
        ("days" = Option<i32>, Query, minimum = 1, maximum = 31, description = "오늘을 포함한 일수. 기본 1")),
    responses((status = 200, body = MesPerformance), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn read_performance(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MesPerformance>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = http::uuid_param(query.as_deref(), "orgId")?;
    let days = match http::search_param(query.as_deref(), "days") {
        Some(text) => {
            let none = Map::new();
            let mut f = Fields::new(&none);
            let days = f.checked_int("days", js_number(&text), 1., Some(31.));
            f.finish(|| days)?
        }
        None => 1,
    };
    performance::read(&pool, &actor, org.as_deref(), days)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/mes/terminal", tag = "mes", operation_id = "mesTerminal",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = Option<String>, Query, format = Uuid), ("workCenterId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = MesTerminal), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
async fn read_terminal(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MesTerminal>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let org = http::uuid_param(query.as_deref(), "orgId")?;
    let center = http::uuid_param(query.as_deref(), "workCenterId")?
        .as_deref()
        .map(parse_id)
        .transpose()?;
    terminal::read(&pool, &actor, org.as_deref(), center)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/mes/terminal", tag = "mes", operation_id = "mesWorkExecute",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Command<Work>,
    responses((status = 200, body = MesResult), (status = 400, body = ApiProblem),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn execute_work(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let (actor, body) = context::command_body(&pool, &config, request).await?;
    let command = dto::work_command(&body)?;
    execute(&pool, &actor, Permission::MesExecute, command)
        .await
        .map(Json)
}

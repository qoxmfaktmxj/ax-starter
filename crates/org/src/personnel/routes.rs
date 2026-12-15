//! HTTP 경계. TS `apps/web/app/api/personnel/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use serde_json::Value;
use sqlx::PgPool;

use super::service::{self, PersonnelCommand, PersonnelOverview, PersonnelQuery};

// `GET /api/personnel`: 인증 401, 조회 조건 Zod 422, `getPersonnel`(권한 403, 사원 404). OpenAPI 계약에
// 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/personnel", tag = "personnel", operation_id = "personnelRead",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("view" = Option<String>, Query),
        ("employee" = Option<String>, Query, max_length = 80),
        ("employeeId" = Option<String>, Query, format = Uuid),
        ("kind" = Option<String>, Query),
        ("page" = Option<i32>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = PersonnelOverview), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<impl IntoResponse, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let input = PersonnelQuery::parse(query.as_deref())?;
    let overview = service::read(&pool, &actor, input).await?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(overview),
    ))
}

// `POST /api/personnel`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문 Zod 422(감사 없음),
// `changePersonnel`. 성공 본문은 `{ id }`다.
#[utoipa::path(post, path = "/api/personnel", tag = "personnel", operation_id = "changePersonnel",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PersonnelCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = PersonnelCommand::parse(&body)?;
    service::change(&pool, &actor, input).await.map(Json)
}

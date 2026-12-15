//! HTTP 경계. TS `apps/web/app/api/org-master/{,corporations/}route.ts`와
//! `apps/web/app/api/approval-http.ts` `workspaceRoute`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    corporations::{self, CorporationCommand, CorporationDirectory},
    service::{self, Department, DepartmentCommand},
};

// `GET /api/org-master`: 폐지하지 않은 부서 목록. OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는
// 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/org-master", tag = "org-master", operation_id = "orgMasterDepartments",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = Vec<Department>), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn departments(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<Vec<Department>>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::list(&pool, &actor).await.map(Json)
}

// `POST /api/org-master`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문 422(세부 없음), 쓰기.
// 성공 본문은 저장한 부서의 `{ id, rowVersion }`이다.
#[utoipa::path(post, path = "/api/org-master", tag = "org-master", operation_id = "orgMasterSaveDepartment",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = DepartmentCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn save_department(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = DepartmentCommand::parse(&body)?;
    service::save(&pool, &actor, input).await.map(Json)
}

// `GET /api/org-master/corporations`: 인증 뒤 쿼리스트링을 `readCorporations`에 넘긴다.
#[utoipa::path(get, path = "/api/org-master/corporations", tag = "org-master",
    operation_id = "orgMasterCorporations",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("asOf" = Option<String>, Query, format = Date),
        ("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = CorporationDirectory), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn corporations(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<CorporationDirectory>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    corporations::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/org-master/corporations`. 성공 본문은 바꾼 법인이나 배정의 `{ id }`다.
#[utoipa::path(post, path = "/api/org-master/corporations", tag = "org-master",
    operation_id = "orgMasterChangeCorporation",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = CorporationCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn change_corporation(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = CorporationCommand::parse(&body)?;
    corporations::change(&pool, &actor, input).await.map(Json)
}

//! HTTP 경계. TS `apps/web/app/api/employees/{[id],batch,query}/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    batch::{self, BatchSaveRequest, BatchSaveResult},
    get_employee, path_id,
    ports::PayrollSalaryPort,
    query::{EmployeePage, EmployeeQuery, EmployeeRowSchema, query_employees},
};

// `GET /api/employees/[id]`: 인증, 조회 권한과 범위, id(UUID 검사 없음, DB가 받지 않으면 500), 조회.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/employees/{id}", tag = "employees",
    operation_id = "getEmployee",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, body = EmployeeRowSchema), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn detail(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let id = path_id(&actor, &id)?;
    get_employee(&pool, &actor, id, false).await.map(Json)
}

// `POST /api/employees/batch`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기와 검사(깨진 JSON 500,
// Zod 422, 둘 다 `employee.batch FAILED` 감사), 저장(상태 200/409/422와 결과 본문).
#[utoipa::path(post, path = "/api/employees/batch", tag = "employees",
    operation_id = "saveEmployeeBatch",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = BatchSaveRequest,
    responses((status = 200, body = BatchSaveResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = BatchSaveResult), (status = 413, body = ApiProblem),
        (status = 422, body = BatchSaveResult), (status = 500, body = ApiProblem)))]
pub(super) async fn save(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    State(salaries): State<Arc<dyn PayrollSalaryPort>>,
    request: Request,
) -> Result<(StatusCode, Json<Value>), ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let input = match http::read_json(request)
        .await
        .and_then(|body| BatchSaveRequest::parse(&body))
    {
        Ok(input) => input,
        Err(problem) => return Err(batch::rejected(&pool, &actor, problem).await),
    };
    let (status, result) = batch::save_batch(&pool, &actor, salaries.as_ref(), &input).await?;
    Ok((status, Json(result)))
}

// `POST /api/employees/query`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기(깨진 JSON 500)와
// 검사(Zod 422), 조회 권한과 범위 403, 조회.
#[utoipa::path(post, path = "/api/employees/query", tag = "employees",
    operation_id = "queryEmployees",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = EmployeeQuery,
    responses((status = 200, body = EmployeePage), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn query(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<EmployeePage>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json(request).await?;
    let input = EmployeeQuery::parse(&body)?;
    query_employees(&pool, &actor, input, false).await.map(Json)
}

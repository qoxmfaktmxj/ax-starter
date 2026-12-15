//! HTTP 경계. TS `apps/web/app/api/org-master/{chart,reorganizations}/route.ts`와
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

use super::service::{self, Directory, OrgChart, ReorganizationCommand};

// `GET /api/org-master/chart`: 인증 뒤 쿼리스트링을 `readOrgChart`에 넘긴다. OpenAPI 계약에 설명이 들어가지
// 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/org-master/chart", tag = "org-master", operation_id = "orgMasterChart",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("asOf" = Option<String>, Query, format = Date),
        ("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = OrgChart), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn chart(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<OrgChart>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::chart(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `GET /api/org-master/reorganizations`: 인증 뒤 쿼리스트링을 `readReorganizations`에 넘긴다.
#[utoipa::path(get, path = "/api/org-master/reorganizations", tag = "org-master",
    operation_id = "orgMasterReorganizations",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = Directory), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn plans(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<Directory>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::directory(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/org-master/reorganizations`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문
// 422(세부 없음), 쓰기. 성공 본문은 바꾼 개편안의 `{ id, rowVersion }`이다.
#[utoipa::path(post, path = "/api/org-master/reorganizations", tag = "org-master",
    operation_id = "orgMasterChangeReorganization",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ReorganizationCommand,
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
    let input = ReorganizationCommand::parse(&body)?;
    service::change(&pool, &actor, input).await.map(Json)
}

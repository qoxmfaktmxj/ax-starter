//! HTTP 경계. TS `apps/web/app/api/organization/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{
    ApiProblem, Config,
    audit::{self, AuditEvent, AuditOutcome},
    http,
};
use axum::{
    Json,
    extract::{Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    OrganizationOverview, OverviewView, overview,
    update::{self, OrganizationUpdate, Reply},
};

// `GET /api/organization`: 조직 화면의 디렉터리 개요(`getOrganizationOverview(ctx)`, 기본 view).
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/organization", tag = "organization",
    operation_id = "organizationOverview",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = OrganizationOverview), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<OrganizationOverview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    overview(&pool, &actor, OverviewView::Directory)
        .await
        .map(Json)
}

// `POST /api/organization`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문 오류면
// `organization.update FAILED` 감사(대상 없음) 뒤 Zod 422, 변경.
#[utoipa::path(post, path = "/api/organization", tag = "organization",
    operation_id = "updateOrganization",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = OrganizationUpdate,
    responses((status = 200, body = Reply), (status = 401, body = ApiProblem),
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
    let input = match OrganizationUpdate::parse(&body) {
        Ok(input) => input,
        Err(problem) => {
            let event = AuditEvent::new(&actor, update::OPERATION, AuditOutcome::Failed);
            audit::write_failure(&pool, event).await?;
            return Err(problem);
        }
    };
    update::update(&pool, &actor, input).await.map(Json)
}

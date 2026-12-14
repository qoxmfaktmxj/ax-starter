//! HTTP 경계. TS `apps/web/app/api/audit/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
use axum::{
    Json,
    extract::{RawQuery, State},
    http::HeaderMap,
};
use sqlx::PgPool;

use super::service::{self, AuditEvents};

// `url.searchParams.get(name)`: 같은 키가 여럿이면 첫 값.
fn first(query: &str, name: &str) -> Option<String> {
    form_urlencoded::parse(query.as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

// `GET /api/audit`: 인증 뒤 권한, 범위 순으로 본다. 응답에 Cache-Control을 넣지 않는다.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/audit", tag = "audit", operation_id = "listAuditEvents",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("from" = Option<String>, Query), ("to" = Option<String>, Query)),
    responses((status = 200, body = AuditEvents), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn list(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<AuditEvents>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let query = query.unwrap_or_default();
    service::list(
        &pool,
        &actor,
        first(&query, "from").as_deref(),
        first(&query, "to").as_deref(),
    )
    .await
    .map(Json)
}

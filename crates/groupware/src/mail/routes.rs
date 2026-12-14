//! HTTP 경계. TS `apps/web/app/api/mail/route.ts`, `apps/web/app/api/mail/open/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::{HeaderMap, header},
    response::IntoResponse,
};
use sqlx::PgPool;

use super::{
    dto::{Compose, ListQuery, MailDetail, MailPage, MailRow, OpenRequest},
    service,
};

// `GET /api/mail`: 인증 뒤 `mailboxQuery.parse`(422), `listMail`.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/mail", tag = "mail", operation_id = "listMail",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("box" = Option<String>, Query), ("page" = Option<String>, Query)),
    responses((status = 200, body = MailPage), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem), (status = 503, body = ApiProblem)))]
pub(super) async fn list(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<impl IntoResponse, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let query = ListQuery::parse(query.as_deref())?;
    let page = service::list(&pool, &config, &actor, query).await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(page)))
}

// `POST /api/mail`: 요청 출처 403, JSON 415, 인증, `sendMail`(검사 422, 권한 403, 설정 503, 내용 다른 재요청 409).
#[utoipa::path(post, path = "/api/mail", tag = "mail", operation_id = "sendMail",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = Compose,
    responses((status = 200, body = MailRow), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 415, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem), (status = 503, body = ApiProblem)))]
pub(super) async fn send(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<MailRow>, ApiProblem> {
    let headers = request.headers().clone();
    http::assert_same_origin(&headers, &config)?;
    http::assert_json(&headers)?;
    let actor = context::resolve(&pool, &headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::send(&pool, &config, &actor, &body).await.map(Json)
}

// `POST /api/mail/open`: 요청 출처 403, JSON 415, 인증, 본문 검사 422, `readMail`.
#[utoipa::path(post, path = "/api/mail/open", tag = "mail", operation_id = "openMail",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = OpenRequest,
    responses((status = 200, body = MailDetail), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 415, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem),
        (status = 503, body = ApiProblem)))]
pub(super) async fn open(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<impl IntoResponse, ApiProblem> {
    let headers = request.headers().clone();
    http::assert_same_origin(&headers, &config)?;
    http::assert_json(&headers)?;
    let actor = context::resolve(&pool, &headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = OpenRequest::parse(&body)?;
    let detail = service::read(&pool, &config, &actor, input).await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(detail)))
}

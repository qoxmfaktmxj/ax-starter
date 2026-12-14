//! HTTP 경계. TS `apps/web/app/api/chat/route.ts`.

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

use super::{
    dto::{ChatCommand, ChatQuery, ChatReply, ChatView, ReadReceipt, ReadReply},
    service,
};

// `GET /api/chat`: 인증 뒤 `chatQuery.parse(Object.fromEntries(searchParams))`(422), `queryChat`.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/chat", tag = "chat", operation_id = "queryChat",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("view" = String, Query),
        ("q" = Option<String>, Query, min_length = 1, max_length = 254),
        ("roomId" = Option<String>, Query, format = Uuid),
        ("before" = Option<i32>, Query, minimum = 1, maximum = 2147483647)),
    responses((status = 200, body = ChatView), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn query(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<impl IntoResponse, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let input = ChatQuery::parse(query.as_deref())?;
    let view = service::query(&pool, &actor, input).await?;
    Ok(([(header::CACHE_CONTROL, "private, no-store")], Json(view)))
}

// `POST /api/chat`: 요청 출처 403, JSON 415, 인증, `changeChat`(검사 422, 권한 403, 방 404, 충돌 409).
#[utoipa::path(post, path = "/api/chat", tag = "chat", operation_id = "changeChat",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ChatCommand,
    responses((status = 200, body = ChatReply), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 415, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn change(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers().clone();
    http::assert_same_origin(&headers, &config)?;
    http::assert_json(&headers)?;
    let actor = context::resolve(&pool, &headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::change(&pool, &actor, &body).await.map(Json)
}

// `PUT /api/chat`: 요청 출처 403, JSON 415, 인증, `markChatRead`(검사 422, 권한 403, 방 404).
#[utoipa::path(put, path = "/api/chat", tag = "chat", operation_id = "markChatRead",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ReadReceipt,
    responses((status = 200, body = ReadReply), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 415, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn mark_read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers().clone();
    http::assert_same_origin(&headers, &config)?;
    http::assert_json(&headers)?;
    let actor = context::resolve(&pool, &headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    service::mark_read(&pool, &actor, &body).await.map(Json)
}

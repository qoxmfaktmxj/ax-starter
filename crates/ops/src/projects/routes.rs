//! HTTP 경계. TS `apps/web/app/api/projects/route.ts`와 `apps/web/app/api/approval-http.ts` `workspaceRoute`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    body::Bytes,
    extract::{FromRequest, RawQuery, Request, State},
    http::{HeaderMap, StatusCode, header},
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    dto::ProjectCommand,
    service::{self, Workspace},
};

/// `GET /api/projects`: 인증 뒤 쿼리스트링 전체를 `projectsWorkspace`에 넘긴다.
pub(super) async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<Workspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

/// `POST /api/projects`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, Zod 422, 쓰기.
pub(super) async fn command(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    let json = headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| value.as_bytes().starts_with(b"application/json"));
    if !json {
        return Err(ApiProblem::invalid("JSON 요청이 필요합니다"));
    }
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = read_json(request).await?;
    let input = ProjectCommand::parse(&body)?;
    service::apply(&pool, &actor, input).await.map(Json)
}

/// TS `await request.json().catch(() => null)`: JSON이 아니면 null이다(Zod가 422로 거절한다).
/// 본문 한도(커널 `layers::standard` 2 MiB)를 넘으면 커널 `JsonBody`와 같은 413이다.
async fn read_json(request: Request) -> Result<Value, ApiProblem> {
    match Bytes::from_request(request, &()).await {
        Ok(bytes) => {
            // `Request.json()`은 UTF-8 BOM을 빼고 읽는다.
            let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
            Ok(serde_json::from_slice(text).unwrap_or(Value::Null))
        }
        Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(ApiProblem::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "PAYLOAD_TOO_LARGE",
                "요청 본문은 2 MiB 이하여야 합니다",
            ))
        }
        Err(_) => Ok(Value::Null),
    }
}

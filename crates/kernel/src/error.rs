use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

// 업무 API 오류 응답. 본문 키는 TS `packages/server/http.ts` `errorResponse`와 같다.
// OpenAPI 계약(packages/api-client)에 설명이 들어가지 않도록 문서 주석을 쓰지 않는다.
#[derive(Debug, thiserror::Error, Serialize, ToSchema)]
#[error("{code}: {message}")]
#[serde(rename_all = "camelCase")]
pub struct ApiProblem {
    #[serde(skip)]
    pub status: StatusCode,
    pub code: String,
    pub message: String,
    pub correlation_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub approval_id: Option<Uuid>,
    // 키 순서를 지키는 Value(preserve_order)는 크기가 커서 `Result` 오류 크기를 줄이려고 `Box`로 둔다.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Value>)]
    pub details: Option<Box<Value>>,
    // 입력 검증 실패에만 쓴다(Zod `issues`와 같은 형태). `Result` 오류 크기를 줄이려고 `Box<[_]>`로 둔다.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Vec<Value>>)]
    pub issues: Option<Box<[Value]>>,
}

impl ApiProblem {
    pub fn new(status: StatusCode, code: &str, message: &str) -> Self {
        Self {
            status,
            code: code.to_owned(),
            message: message.to_owned(),
            // 요청 안에서는 응답 `x-request-id`와 같은 값을 쓴다.
            correlation_id: crate::layers::request_id().unwrap_or_else(Uuid::new_v4),
            approval_id: None,
            details: None,
            issues: None,
        }
    }

    pub fn invalid(message: &str) -> Self {
        Self::new(StatusCode::UNPROCESSABLE_ENTITY, "VALIDATION", message)
    }

    pub fn conflict(message: &str, code: &str) -> Self {
        Self::new(StatusCode::CONFLICT, code, message)
    }

    pub fn not_found(message: &str) -> Self {
        Self::new(StatusCode::NOT_FOUND, "NOT_FOUND", message)
    }

    pub fn forbidden(message: &str) -> Self {
        Self::new(StatusCode::FORBIDDEN, "FORBIDDEN", message)
    }

    pub fn unauthorized() -> Self {
        Self::new(
            StatusCode::UNAUTHORIZED,
            "UNAUTHENTICATED",
            "로그인이 필요합니다",
        )
    }

    /// 처리하지 못한 오류. 원인은 응답에 넣지 않는다.
    pub fn internal() -> Self {
        Self::new(
            StatusCode::INTERNAL_SERVER_ERROR,
            "INTERNAL",
            "요청을 처리하지 못했습니다",
        )
    }
}

impl IntoResponse for ApiProblem {
    fn into_response(self) -> Response {
        (self.status, Json(self)).into_response()
    }
}

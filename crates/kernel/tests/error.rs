#![allow(clippy::unwrap_used, clippy::expect_used)]

use ax_kernel::ApiProblem;
use axum::{body::to_bytes, http::StatusCode, response::IntoResponse};
use serde_json::Value;
use uuid::Uuid;

#[tokio::test]
async fn invalid_responds_422_with_ts_error_keys() {
    let response = ApiProblem::invalid("x").into_response();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
    let mut keys: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["code", "correlationId", "message"]);
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "x");
    assert!(Uuid::parse_str(body["correlationId"].as_str().unwrap()).is_ok());
}

#[test]
fn constructors_use_ts_status_and_codes() {
    let cases = [
        (ApiProblem::conflict("x", "CONFLICT"), 409, "CONFLICT"),
        (
            ApiProblem::conflict("x", "VERSION_CONFLICT"),
            409,
            "VERSION_CONFLICT",
        ),
        (ApiProblem::not_found("x"), 404, "NOT_FOUND"),
        (ApiProblem::forbidden("x"), 403, "FORBIDDEN"),
        (ApiProblem::unauthorized(), 401, "UNAUTHENTICATED"),
    ];
    for (problem, status, code) in cases {
        assert_eq!(problem.status.as_u16(), status);
        assert_eq!(problem.code, code);
    }
    assert_eq!(ApiProblem::unauthorized().message, "로그인이 필요합니다");
}

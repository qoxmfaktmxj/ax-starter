#![allow(clippy::unwrap_used, clippy::expect_used)]

use ax_kernel::validate::Valid;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

#[derive(Deserialize, garde::Validate)]
struct Input {
    #[garde(length(chars, min = 1))]
    name: String,
}

async fn send(body: Value) -> (StatusCode, Vec<u8>) {
    let app = Router::new().route(
        "/input",
        post(|Valid(input): Valid<Input>| async move { input.name }),
    );
    let response = app
        .oneshot(
            Request::post("/input")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    (
        status,
        to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap()
            .to_vec(),
    )
}

#[tokio::test]
async fn valid_input_reaches_the_handler() {
    let (status, body) = send(json!({ "name": "홍길동" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "홍길동".as_bytes());
}

#[tokio::test]
async fn invalid_input_uses_ts_validation_shape() {
    let (status, body) = send(json!({ "name": "" })).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "입력값을 확인하세요");
    assert!(body["correlationId"].is_string());
    assert_eq!(body["details"]["formErrors"], json!([]));
    assert_eq!(
        body["details"]["fieldErrors"]["name"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(body["issues"][0]["path"], json!(["name"]));
    assert!(body["issues"][0]["message"].is_string());
}

async fn assert_field_issue(body: Value) {
    let (status, body) = send(body).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "입력값을 확인하세요");
    assert!(body["correlationId"].is_string());
    assert_eq!(body["details"]["formErrors"], json!([]));
    let messages = body["details"]["fieldErrors"]["name"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert!(messages[0].is_string());
    assert_eq!(body["issues"].as_array().unwrap().len(), 1);
    assert_eq!(body["issues"][0]["path"], json!(["name"]));
    assert_eq!(body["issues"][0]["message"], messages[0]);
}

#[tokio::test]
async fn missing_required_field_reports_the_field() {
    assert_field_issue(json!({})).await;
}

#[tokio::test]
async fn type_mismatch_reports_the_field() {
    assert_field_issue(json!({ "name": 1 })).await;
}

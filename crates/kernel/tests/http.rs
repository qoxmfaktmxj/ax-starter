#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use ax_kernel::{
    Config,
    http::{JsonBody, assert_same_origin},
};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
    routing::post,
};
use serde_json::Value;
use tower::ServiceExt;

fn config() -> Config {
    let vars = HashMap::from([
        ("APP_PROFILE", "test"),
        ("APP_ORIGIN", "http://portal:8080"),
        ("DATABASE_URL", "postgres://ax:ax@test-db:5432/ax_e2e"),
    ]);
    Config::from_lookup(|key| vars.get(key).map(|value| (*value).to_owned())).unwrap()
}

fn origin(value: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::ORIGIN, HeaderValue::from_str(value).unwrap());
    headers
}

#[test]
fn origin_must_match_exactly() {
    let config = config();
    assert!(assert_same_origin(&origin("http://portal:8080"), &config).is_ok());
    for headers in [origin("http://portal:8080/"), HeaderMap::new()] {
        let problem = assert_same_origin(&headers, &config).unwrap_err();
        assert_eq!(problem.status, StatusCode::FORBIDDEN);
        assert_eq!(problem.code, "FORBIDDEN");
    }
}

async fn send(content_type: &str, body: &str) -> (StatusCode, Value) {
    let app = Router::new().route(
        "/echo",
        post(|JsonBody(value): JsonBody<Value>| async move { axum::Json(value) }),
    );
    let response = app
        .oneshot(
            Request::post("/echo")
                .header(header::CONTENT_TYPE, content_type)
                .body(Body::from(body.to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

#[tokio::test]
async fn json_body_accepts_application_json() {
    let (status, body) = send("application/json; charset=utf-8", r#"{"a":1}"#).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["a"], 1);
}

#[tokio::test]
async fn json_body_requires_json_content_type() {
    let (status, body) = send("text/plain", r#"{"a":1}"#).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "JSON 요청이 필요합니다");
}

#[tokio::test]
async fn json_body_rejects_malformed_json_as_validation() {
    let (status, body) = send("application/json", "{").await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(body["code"], "VALIDATION");
}

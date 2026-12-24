#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use ax_kernel::{
    Config,
    http::{JsonBody, assert_json, assert_same_origin, read_json, read_json_or_null},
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

/// `Object.fromEntries(searchParams)`는 마지막 값, `searchParams.get`은 첫 값이다. `+`와 퍼센트 인코딩을 푼다.
#[test]
fn search_params_follow_url_search_params() {
    use ax_kernel::http::{search_param, search_params};
    let query = Some("page=1&date=2026-01-02&page=+2&name=%EA%B0%80%20x&empty=");
    let object = search_params(query);
    assert_eq!(
        Value::Object(object),
        serde_json::json!({ "page": " 2", "date": "2026-01-02", "name": "가 x", "empty": "" })
    );
    assert_eq!(search_param(query, "page").as_deref(), Some("1"));
    assert_eq!(search_param(query, "empty").as_deref(), Some(""));
    assert_eq!(search_param(query, "none"), None);
    assert_eq!(search_param(None, "page"), None);
    assert!(search_params(None).is_empty());
}

#[test]
fn uuid_param_uses_first_value_and_root_uuid_error() {
    use ax_kernel::http::uuid_param;
    let id = "A0000000-0000-4000-8000-000000000001";
    assert_eq!(uuid_param(None, "orgId").unwrap(), None);
    let query = format!("orgId={id}&orgId=wrong");
    assert_eq!(
        uuid_param(Some(&query), "orgId").unwrap().as_deref(),
        Some(id)
    );
    for query in [format!("orgId=wrong&orgId={id}"), "orgId=".to_owned()] {
        let problem = uuid_param(Some(&query), "orgId").unwrap_err();
        assert_eq!(problem.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(
            *problem.issues.unwrap(),
            [serde_json::json!({"path":[],"message":"Invalid UUID"})]
        );
    }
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

#[test]
fn assert_json_requires_application_json_prefix() {
    let headers = |value: &str| {
        let mut headers = HeaderMap::new();
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_str(value).unwrap());
        headers
    };
    assert!(assert_json(&headers("application/json")).is_ok());
    assert!(assert_json(&headers("application/json; charset=utf-8")).is_ok());
    for headers in [
        headers("text/plain"),
        headers("Application/JSON"),
        HeaderMap::new(),
    ] {
        let problem = assert_json(&headers).unwrap_err();
        assert_eq!(problem.status, StatusCode::UNPROCESSABLE_ENTITY);
        assert_eq!(problem.code, "VALIDATION");
        assert_eq!(problem.message, "JSON 요청이 필요합니다");
    }
}

/// `read_json_or_null`을 부르는 라우트. 결과 Value를 직렬화한 문자열을 `{ "body": ... }`로 돌려준다
/// (깊은 중첩도 응답에서 다시 읽을 수 있게 한다).
async fn read(body: Vec<u8>) -> (StatusCode, Value) {
    let app = Router::new().route(
        "/read",
        post(|request: axum::extract::Request| async move {
            read_json_or_null(request)
                .await
                .map(|body| axum::Json(serde_json::json!({ "body": body.to_string() })))
        }),
    );
    let response = app
        .oneshot(
            Request::post("/read")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}

/// TS `request.json().catch(() => null)`: JSON이면 그 값, BOM은 빼고 읽는다.
#[tokio::test]
async fn read_json_or_null_reads_json_and_strips_bom() {
    let (status, body) = read(br#"{"a":[1,"x"]}"#.to_vec()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["body"], r#"{"a":[1,"x"]}"#);
    let (status, body) = read(b"\xEF\xBB\xBF\"bom\"".to_vec()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["body"], r#""bom""#);
    let depth = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n)).into_bytes();
    let (_, body) = read(depth(127)).await;
    assert_eq!(body["body"].as_str().unwrap().len(), 254);
}

/// 깨진 JSON과 모듈 문서의 TS 차이 입력(1e400, 짝 없는 서로게이트, 잘못된 UTF-8, 깊이 128 이상)은 null이다.
#[tokio::test]
async fn read_json_or_null_turns_unreadable_bodies_into_null() {
    let depth = |n: usize| format!("{}{}", "[".repeat(n), "]".repeat(n)).into_bytes();
    for body in [
        b"{".to_vec(),
        Vec::new(),
        b"1e400".to_vec(),
        br#""\ud800""#.to_vec(),
        b"\"\xFF\"".to_vec(),
        b"\xEF\xBB\xBF\xEF\xBB\xBF{}".to_vec(),
        depth(128),
    ] {
        let (status, value) = read(body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        assert_eq!(value["body"], "null", "{body:?}");
    }
}

/// 본문 한도(2 MiB)를 넘으면 `JsonBody`와 같은 413이다.
#[tokio::test]
async fn read_json_or_null_rejects_oversized_body() {
    let mut body = b"\"".to_vec();
    body.resize(2 * 1024 * 1024 + 8, b'a');
    body.push(b'"');
    let (status, value) = read(body).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(value["code"], "PAYLOAD_TOO_LARGE");
    assert_eq!(value["message"], "요청 본문은 2 MiB 이하여야 합니다");
}

/// TS `await request.json()`(catch 없음): JSON이면 그 값(BOM은 뺀다), 깨진 JSON과 빈 본문은 500이다.
#[tokio::test]
async fn read_json_reads_json_and_rejects_others_with_500() {
    let app = || {
        Router::new().route(
            "/read",
            post(|request: axum::extract::Request| async move {
                read_json(request)
                    .await
                    .map(|body| axum::Json(serde_json::json!({ "body": body })))
            }),
        )
    };
    for (body, status) in [
        (b"\xEF\xBB\xBF{\"a\":1}".to_vec(), StatusCode::OK),
        (b"{".to_vec(), StatusCode::INTERNAL_SERVER_ERROR),
        (Vec::new(), StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let response = app()
            .oneshot(
                Request::post("/read")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.clone()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status, "{body:?}");
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        if status == StatusCode::OK {
            assert_eq!(value["body"], serde_json::json!({ "a": 1 }));
        } else {
            assert_eq!(value["code"], "INTERNAL");
        }
    }
}

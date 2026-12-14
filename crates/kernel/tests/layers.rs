#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::time::Duration;

use std::collections::HashMap;

use ax_kernel::{
    ApiProblem, Config,
    http::{JsonBody, assert_same_origin},
    layers::{self, BoundedMultipart},
};
use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::FromRequestParts,
    http::{Request, StatusCode, header, request::Parts},
    response::Response,
    routing::{get, post},
};
use serde_json::Value;
use tower::ServiceExt;

const MIB: usize = 1024 * 1024;
const FILE_MAX: usize = 5 * MIB;
const BODY_MAX: usize = 5 * MIB + 32 * 1024;
const BOUNDARY: &str = "ax-test-boundary";
const ORIGIN: &str = "http://portal:8080";

/// 쿠키가 없으면 401. 업로드 본문보다 인증을 먼저 판정하는 핸들러를 흉내 낸다.
struct Authenticated;

impl<S: Send + Sync> FromRequestParts<S> for Authenticated {
    type Rejection = ApiProblem;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        if parts.headers.contains_key(header::COOKIE) {
            Ok(Self)
        } else {
            Err(ApiProblem::unauthorized())
        }
    }
}

/// Origin이 APP_ORIGIN과 다르면 403.
struct SameOrigin;

impl<S: Send + Sync> FromRequestParts<S> for SameOrigin {
    type Rejection = ApiProblem;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        let vars = HashMap::from([
            ("APP_PROFILE", "test"),
            ("APP_ORIGIN", ORIGIN),
            ("DATABASE_URL", "postgres://ax:ax@test-db:5432/ax_e2e"),
        ]);
        let config =
            Config::from_lookup(|key| vars.get(key).map(|value| (*value).to_owned())).unwrap();
        assert_same_origin(&parts.headers, &config).map(|()| Self)
    }
}

fn app() -> Router {
    let routes = Router::new()
        .route("/json", post(|JsonBody(_): JsonBody<Value>| async { "ok" }))
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(Duration::from_secs(31)).await;
                "late"
            }),
        )
        .route(
            "/panic",
            get(|| async {
                if true {
                    panic!("test panic");
                }
                "unreachable"
            }),
        );
    let uploads = Router::new()
        .route(
            "/upload",
            post(|upload: BoundedMultipart| async move {
                upload
                    .fields
                    .iter()
                    .map(|field| field.bytes.len())
                    .sum::<usize>()
                    .to_string()
            }),
        )
        .route(
            "/upload-slow",
            post(|_: BoundedMultipart| async {
                tokio::time::sleep(Duration::from_secs(31)).await;
                "late"
            }),
        )
        .route(
            "/upload-auth",
            post(|_: SameOrigin, _: Authenticated, _: BoundedMultipart| async { "ok" }),
        );
    layers::standard(routes).merge(layers::upload(uploads, FILE_MAX, BODY_MAX))
}

fn multipart(file_len: usize) -> Vec<u8> {
    let mut body = format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    )
    .into_bytes();
    body.extend(std::iter::repeat_n(b'a', file_len));
    body.extend(format!("\r\n--{BOUNDARY}--\r\n").into_bytes());
    body
}

fn upload_request(path: &str, file_len: usize) -> Request<Body> {
    Request::post(path)
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .body(Body::from(multipart(file_len)))
        .unwrap()
}

async fn send(request: Request<Body>) -> (Response<()>, Bytes) {
    let response = app().oneshot(request).await.unwrap();
    assert!(
        response.headers().contains_key("x-request-id"),
        "x-request-id 응답 헤더가 필요합니다"
    );
    let (parts, body) = response.into_parts();
    (
        Response::from_parts(parts, ()),
        to_bytes(body, usize::MAX).await.unwrap(),
    )
}

fn problem(bytes: &Bytes) -> Value {
    let body: Value = serde_json::from_slice(bytes).unwrap();
    assert!(body["message"].is_string());
    assert!(body["correlationId"].is_string());
    body
}

#[tokio::test]
async fn json_body_over_two_mib_is_413() {
    let body = format!("\"{}\"", "a".repeat(3 * MIB));
    let (response, bytes) = send(
        Request::post("/json")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body))
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(problem(&bytes)["code"], "PAYLOAD_TOO_LARGE");
}

#[tokio::test]
async fn upload_of_exactly_five_mib_passes() {
    let (response, bytes) = send(upload_request("/upload", FILE_MAX)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(bytes, FILE_MAX.to_string());
}

#[tokio::test]
async fn upload_over_five_mib_is_file_too_large() {
    let (response, bytes) = send(upload_request("/upload", FILE_MAX + 1)).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let body = problem(&bytes);
    assert_eq!(body["code"], "FILE_TOO_LARGE");
    assert_eq!(body["message"], "파일은 5 MiB 이하여야 합니다");
}

#[tokio::test]
async fn upload_body_over_limit_is_file_too_large() {
    let (response, bytes) = send(upload_request("/upload", BODY_MAX)).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(problem(&bytes)["code"], "FILE_TOO_LARGE");
}

#[tokio::test]
async fn upload_requires_multipart() {
    let (response, bytes) = send(
        Request::post("/upload")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from("{}"))
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body = problem(&bytes);
    assert_eq!(body["code"], "VALIDATION");
    assert_eq!(body["message"], "파일 요청 형식이 올바르지 않습니다");
}

#[tokio::test(start_paused = true)]
async fn slow_upload_is_retry_not_timeout() {
    let (response, bytes) = send(upload_request("/upload-slow", 1)).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = problem(&bytes);
    assert_eq!(body["code"], "RETRY");
    assert_eq!(body["message"], "업로드 시간이 초과됐습니다");
}

#[tokio::test(start_paused = true)]
async fn slow_request_is_gateway_timeout() {
    let (response, bytes) = send(Request::get("/slow").body(Body::empty()).unwrap()).await;
    assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(problem(&bytes)["code"], "TIMEOUT");
}

#[tokio::test]
async fn panic_becomes_internal_problem() {
    let (response, bytes) = send(Request::get("/panic").body(Body::empty()).unwrap()).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let mut keys: Vec<&str> = body
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, ["code", "correlationId", "message"]);
    assert_eq!(body["code"], "INTERNAL");
}

fn oversize_upload(origin: &str, cookie: bool) -> Request<Body> {
    let mut request = upload_request("/upload-auth", BODY_MAX + 1);
    let headers = request.headers_mut();
    headers.insert(header::ORIGIN, origin.parse().unwrap());
    headers.insert(header::CONTENT_LENGTH, multipart(BODY_MAX + 1).len().into());
    if cookie {
        headers.insert(header::COOKIE, "session=test".parse().unwrap());
    }
    request
}

#[tokio::test]
async fn unauthenticated_oversize_upload_is_401_before_reading_the_body() {
    let (response, bytes) = send(oversize_upload(ORIGIN, false)).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(problem(&bytes)["code"], "UNAUTHENTICATED");
}

#[tokio::test]
async fn cross_origin_oversize_upload_is_403_before_reading_the_body() {
    let (response, bytes) = send(oversize_upload("http://evil.example.test", true)).await;
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(problem(&bytes)["code"], "FORBIDDEN");
}

#[tokio::test]
async fn authorized_oversize_upload_is_file_too_large() {
    let (response, bytes) = send(oversize_upload(ORIGIN, true)).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(problem(&bytes)["code"], "FILE_TOO_LARGE");
}

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use std::collections::HashMap;

use ax_kernel::{
    ApiProblem, Config,
    http::{JsonBody, assert_same_origin},
    layers::{self, BoundedMultipart},
};
use axum::{
    Json, Router,
    body::{Body, Bytes, to_bytes},
    extract::FromRequestParts,
    http::{HeaderMap, Request, StatusCode, header, request::Parts},
    response::Response,
    routing::{get, post},
};
use futures_util::StreamExt;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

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
            "/request-id",
            get(|headers: HeaderMap| async move {
                Json(json!({
                    "header": headers["x-request-id"].to_str().unwrap(),
                    "current": layers::request_id().map(|id| id.to_string()),
                    "problem": ApiProblem::internal().correlation_id.to_string(),
                }))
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
            "/upload-fields",
            post(|upload: BoundedMultipart| async move {
                Json(
                    upload
                        .fields
                        .iter()
                        .map(|field| {
                            json!({
                                "name": field.name,
                                "fileName": field.file_name,
                                "contentType": field.content_type,
                                "bytes": field.bytes.len(),
                            })
                        })
                        .collect::<Vec<_>>(),
                )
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

/// 모든 응답에 UUID `x-request-id`가 있고, 오류 본문의 `correlationId`는 그 값과 같다.
async fn send(request: Request<Body>) -> (Response<()>, Bytes) {
    let response = app().oneshot(request).await.unwrap();
    let request_id: Uuid = response
        .headers()
        .get("x-request-id")
        .expect("x-request-id 응답 헤더가 필요합니다")
        .to_str()
        .unwrap()
        .parse()
        .expect("x-request-id는 서버가 만든 UUID여야 합니다");
    let (parts, body) = response.into_parts();
    let bytes = to_bytes(body, usize::MAX).await.unwrap();
    if let Ok(Value::Object(body)) = serde_json::from_slice::<Value>(&bytes)
        && let Some(correlation_id) = body.get("correlationId")
    {
        assert_eq!(correlation_id, &Value::from(request_id.to_string()));
    }
    (Response::from_parts(parts, ()), bytes)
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
async fn client_request_id_is_replaced_and_visible_to_handlers() {
    let (response, bytes) = send(
        Request::get("/request-id")
            .header("x-request-id", "client-chosen")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(response.status(), StatusCode::OK);
    let header = response.headers()["x-request-id"].to_str().unwrap();
    assert_ne!(header, "client-chosen");
    // 핸들러가 본 요청 헤더, layers::request_id(), 처리 중 만든 ApiProblem이 응답 헤더와 같다.
    let seen: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(seen["header"], header);
    assert_eq!(seen["current"], header);
    assert_eq!(seen["problem"], header);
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

fn raw_upload(content_type: &str, body: &str) -> Request<Body> {
    Request::post("/upload-fields")
        .header(header::CONTENT_TYPE, content_type)
        .body(Body::from(body.to_owned()))
        .unwrap()
}

/// 한 part의 머리글로 만든 본문. 기대값은 Node 24.21 fetch `Response.formData()`(undici 7.29.1)로 잰 값이다.
fn part(headers: &str) -> Request<Body> {
    raw_upload(
        &format!("multipart/form-data; boundary={BOUNDARY}"),
        &format!("--{BOUNDARY}\r\n{headers}\r\n\r\nabc\r\n--{BOUNDARY}--\r\n"),
    )
}

async fn fields(request: Request<Body>) -> Value {
    let (response, bytes) = send(request).await;
    assert_eq!(response.status(), StatusCode::OK, "{bytes:?}");
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn multipart_prefix_without_boundary_is_internal_like_form_data() {
    let (response, bytes) = send(raw_upload(
        "multipart/form-data; charset=utf-8",
        &format!("--{BOUNDARY}--\r\n"),
    ))
    .await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(problem(&bytes)["code"], "INTERNAL");
}

#[tokio::test]
async fn part_headers_follow_undici_form_data() {
    // filename 있는 part는 File이고 Content-Type이 없으면 text/plain, File 생성자처럼 소문자로 바꾼다.
    assert_eq!(
        fields(part(
            r#"Content-Disposition: form-data; name="file"; filename="a.png""#
        ))
        .await,
        json!([{ "name": "file", "fileName": "a.png", "contentType": "text/plain", "bytes": 3 }])
    );
    assert_eq!(
        fields(part(
            "Content-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: IMAGE/PNG  "
        ))
        .await[0]["contentType"],
        "image/png"
    );
    // ASCII 밖 문자가 있으면 빈 문자열이다.
    assert_eq!(
        fields(part(
            "Content-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/p\u{e9}ng"
        ))
        .await[0]["contentType"],
        ""
    );
    // 따옴표 값의 %22, %0A, %0D만 되돌린다(브라우저 인코딩). 백슬래시는 그대로 둔다.
    assert_eq!(
        fields(part(
            r#"Content-Disposition: form-data; name="file"; filename="a%22b%0a%0Dc%41\d.png""#
        ))
        .await[0]["fileName"],
        "a\"b\n\rc%41\\d.png"
    );
    // filename*는 순서와 관계없이 filename보다 우선하고 decodeURIComponent로 푼다.
    assert_eq!(
        fields(part(
            "Content-Disposition: form-data; filename*=UTF-8''%EB%B3%B4.png; name=file; filename=\"x.png\""
        ))
        .await[0]["fileName"],
        "보.png"
    );
    // 빈 filename도 File이다. filename이 없으면 문자열 항목이다.
    assert_eq!(
        fields(part(
            r#"Content-Disposition: form-data; name="file"; filename="""#
        ))
        .await[0]["fileName"],
        ""
    );
    assert_eq!(
        fields(part(r#"Content-Disposition: form-data; name="note""#)).await,
        json!([{ "name": "note", "fileName": null, "contentType": null, "bytes": 3 }])
    );
}

#[tokio::test]
async fn malformed_part_headers_are_internal_like_form_data() {
    for headers in [
        // 닫는 따옴표 없음(백슬래시 이스케이프를 모른다)
        r#"Content-Disposition: form-data; name="file"; filename="a\"b.png""#,
        // filename*는 utf-8만
        "Content-Disposition: form-data; name=\"file\"; filename*=latin1''a.png",
        // decodeURIComponent URIError
        "Content-Disposition: form-data; name=\"file\"; filename*=UTF-8''%E0%A4.png",
        // name 없음
        r#"Content-Disposition: form-data; filename="a.png""#,
        // form-data가 아님
        r#"Content-Disposition: attachment; name="file""#,
        // Content-Disposition 없음
        "Content-Type: image/png",
    ] {
        let (response, bytes) = send(part(headers)).await;
        assert_eq!(
            response.status(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "{headers}"
        );
        assert_eq!(problem(&bytes)["code"], "INTERNAL");
    }
}

/// 읽은 바이트 수를 세는 업로드 본문. Content-Length와 실제 길이가 같다.
fn counted_upload(origin: &str, cookie: bool) -> (Request<Body>, Arc<AtomicUsize>, usize) {
    let body = multipart(BODY_MAX + 1);
    let total = body.len();
    let read = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&read);
    let chunks: Vec<Bytes> = body.chunks(64 * 1024).map(Bytes::copy_from_slice).collect();
    let stream = futures_util::stream::iter(chunks).map(move |chunk| {
        counter.fetch_add(chunk.len(), Ordering::SeqCst);
        Ok::<_, std::convert::Infallible>(chunk)
    });
    let mut request = Request::post("/upload-auth")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .header(header::CONTENT_LENGTH, total)
        .header(header::ORIGIN, origin)
        .body(Body::from_stream(stream))
        .unwrap();
    if cookie {
        request
            .headers_mut()
            .insert(header::COOKIE, "session=test".parse().unwrap());
    }
    (request, read, total)
}

/// 본문을 다 읽기 전에 거절해도 남은 본문을 버리며 끝까지 읽는다(Node http 서버와 같다).
/// 읽지 않고 닫으면 앞단 Caddy가 본문을 쓰다 broken pipe를 만나 502를 낸다.
#[tokio::test]
async fn early_rejection_drains_the_rest_of_the_upload_body() {
    for (origin, cookie, status) in [
        (ORIGIN, false, StatusCode::UNAUTHORIZED),
        ("http://evil.example.test", true, StatusCode::FORBIDDEN),
        (ORIGIN, true, StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let (request, read, total) = counted_upload(origin, cookie);
        let (response, _) = send(request).await;
        assert_eq!(response.status(), status);
        assert_eq!(read.load(Ordering::SeqCst), total, "{status}");
    }
}

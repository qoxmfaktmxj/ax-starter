#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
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
            "/upload-hex",
            post(|upload: BoundedMultipart| async move {
                Json(
                    upload
                        .fields
                        .iter()
                        .map(|field| {
                            field
                                .bytes
                                .iter()
                                .map(|byte| format!("{byte:02x}"))
                                .collect::<String>()
                        })
                        .collect::<Vec<_>>(),
                )
            }),
        )
        .route(
            "/upload-deadline",
            post(|upload: BoundedMultipart| async move {
                (upload.deadline - tokio::time::Instant::now())
                    .as_secs()
                    .to_string()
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

/// TS route.ts:29-37: 30초 signal은 Origin과 인증 뒤 본문 읽기부터 걸린다. 본문이 30초 안에 끝나지
/// 않으면 503 RETRY다.
#[tokio::test(start_paused = true)]
async fn slow_upload_body_is_retry_not_timeout() {
    let (request, _) = stalled_upload(ORIGIN, true);
    let (response, bytes) = send(request).await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = problem(&bytes);
    assert_eq!(body["code"], "RETRY");
    assert_eq!(body["message"], "업로드 시간이 초과됐습니다");
}

/// 본문을 다 읽은 뒤의 처리(저장, insert)는 계층의 시간 한도 밖이다. TS는 insert에 signal을 쓰지 않는다.
#[tokio::test(start_paused = true)]
async fn slow_handler_after_the_body_is_not_cut() {
    let (response, bytes) = send(upload_request("/upload-slow", 1)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(bytes, "late");
}

/// 업로드 시간 한도는 핸들러가 본문을 읽기 시작할 때부터 센다(TS는 인증 뒤 AbortSignal.timeout).
#[tokio::test(start_paused = true)]
async fn upload_deadline_starts_when_the_body_is_read() {
    let (response, bytes) = send(upload_request("/upload-deadline", 1)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(bytes, "30");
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

/// 업로드 본문 시험 도구: 읽은 바이트 수와 본문이 버려졌는지(연결 닫기)를 센다.
struct Probe {
    read: Arc<AtomicUsize>,
    dropped: Arc<AtomicBool>,
}

impl Probe {
    fn read(&self) -> usize {
        self.read.load(Ordering::SeqCst)
    }

    /// 계층이 본문을 버릴 때까지 기다린다(배경 drain 끝).
    async fn wait_dropped(&self) {
        tokio::time::timeout(Duration::from_secs(20), async {
            while !self.dropped.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("upload body was never dropped");
    }
}

struct DropFlag(Arc<AtomicBool>);

impl Drop for DropFlag {
    fn drop(&mut self) {
        self.0.store(true, Ordering::SeqCst);
    }
}

/// 32 KiB 조각 스트림을 본문으로 쓰는 업로드 요청. `length`가 있으면 Content-Length로 보낸다.
fn probed_upload(
    origin: &str,
    cookie: bool,
    length: Option<usize>,
    chunks: impl futures_util::Stream<Item = Bytes> + Send + 'static,
) -> (Request<Body>, Probe) {
    let read = Arc::new(AtomicUsize::new(0));
    let dropped = Arc::new(AtomicBool::new(false));
    let (counter, flag) = (Arc::clone(&read), DropFlag(Arc::clone(&dropped)));
    let stream = chunks.map(move |chunk| {
        let _ = &flag;
        counter.fetch_add(chunk.len(), Ordering::SeqCst);
        Ok::<_, std::convert::Infallible>(chunk)
    });
    let mut request = Request::post("/upload-auth")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .header(header::ORIGIN, origin);
    if let Some(length) = length {
        request = request.header(header::CONTENT_LENGTH, length);
    }
    if cookie {
        request = request.header(header::COOKIE, "session=test");
    }
    let request = request.body(Body::from_stream(stream)).unwrap();
    (request, Probe { read, dropped })
}

const CHUNK: usize = 32 * 1024;

fn chunks_of(body: Vec<u8>) -> impl futures_util::Stream<Item = Bytes> + Send + 'static {
    let chunks: Vec<Bytes> = body.chunks(CHUNK).map(Bytes::copy_from_slice).collect();
    futures_util::stream::iter(chunks)
}

/// 끝나지 않는 본문: 조각 하나 뒤 멈춘다.
fn stalled_upload(origin: &str, cookie: bool) -> (Request<Body>, Probe) {
    let first = futures_util::stream::iter([Bytes::from(multipart(1)[..10].to_vec())]);
    probed_upload(
        origin,
        cookie,
        None,
        first.chain(futures_util::stream::pending()),
    )
}

/// 한도 안 본문을 다 읽기 전에 거절하면(401, 403) 응답을 먼저 보내고 남은 본문은 배경에서 끝까지 버리며
/// 읽는다. 읽지 않고 닫으면 앞단 Caddy가 본문을 쓰다 끊겨 502를 낸다.
#[tokio::test]
async fn early_rejection_drains_a_within_cap_body_in_the_background() {
    for (origin, cookie, status) in [
        (ORIGIN, false, StatusCode::UNAUTHORIZED),
        ("http://evil.example.test", true, StatusCode::FORBIDDEN),
    ] {
        let body = multipart(5 * MIB);
        let total = body.len();
        assert!(total <= BODY_MAX);
        let (request, probe) = probed_upload(origin, cookie, Some(total), chunks_of(body));
        let (response, _) = send(request).await;
        assert_eq!(response.status(), status);
        probe.wait_dropped().await;
        assert_eq!(probe.read(), total, "{status}");
    }
}

/// 익명 401은 본문을 기다리지 않고 바로 응답한다. 배경 drain은 한도(5 MiB + 32 KiB)까지만 읽고
/// 본문을 버린다(연결 닫기). 한도를 넘는 본문은 잘린다.
#[tokio::test]
async fn anonymous_endless_upload_answers_at_once_and_reads_at_most_the_cap() {
    let endless = futures_util::stream::repeat(Bytes::from(vec![b'a'; CHUNK]));
    let (request, probe) = probed_upload(ORIGIN, false, None, endless);
    let started = std::time::Instant::now();
    let (response, _) = send(request).await;
    assert!(started.elapsed() < Duration::from_secs(1));
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    probe.wait_dropped().await;
    assert!(probe.read() <= BODY_MAX, "{}", probe.read());
    assert!(probe.read() >= BODY_MAX - CHUNK, "{}", probe.read());
}

/// Content-Length가 한도를 넘는 413도 배경 drain은 한도까지만 읽는다.
#[tokio::test]
async fn declared_oversize_drain_reads_at_most_the_cap() {
    let body = multipart(BODY_MAX + 1);
    let total = body.len();
    let (request, probe) = probed_upload(ORIGIN, true, Some(total), chunks_of(body));
    let (response, bytes) = send(request).await;
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(problem(&bytes)["code"], "FILE_TOO_LARGE");
    probe.wait_dropped().await;
    assert!(probe.read() <= BODY_MAX, "{}", probe.read());
}

/// 본문이 멈추면 배경 drain은 5초 뒤 본문을 버린다.
#[tokio::test(start_paused = true)]
async fn drain_of_a_stalled_body_stops_after_five_seconds() {
    let (request, probe) = stalled_upload(ORIGIN, false);
    let started = tokio::time::Instant::now();
    let (response, _) = send(request).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    probe.wait_dropped().await;
    let waited = started.elapsed();
    assert!(waited >= Duration::from_secs(5), "{waited:?}");
    assert!(waited < Duration::from_secs(6), "{waited:?}");
}

/// part 머리글과 본문(라틴1 바이트)으로 `/upload-hex`를 불러 첫 part의 바이트를 16진수로 받는다.
async fn decoded(headers: &str, body: &[u8]) -> String {
    let mut raw = format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n{headers}\r\n"
    )
    .into_bytes();
    raw.extend_from_slice(body);
    raw.extend(format!("\r\n--{BOUNDARY}--\r\n").into_bytes());
    let request = Request::post("/upload-hex")
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .body(Body::from(raw))
        .unwrap();
    let (response, bytes) = send(request).await;
    assert_eq!(response.status(), StatusCode::OK, "{headers:?} {body:?}");
    let fields: Vec<String> = serde_json::from_slice(&bytes).unwrap();
    fields[0].clone()
}

/// `Content-Transfer-Encoding: base64` part는 undici `formData()`처럼 Node `Buffer.from(text, "base64")`로
/// 푼다. 값은 앞뒤 공백, 탭을 뺀 뒤 소문자 `base64`와 정확히 같아야 하고, 머리글이 여럿이면 마지막 값이다.
/// 다른 값(quoted-printable, 7bit 등)은 그대로 둔다. 기대값은 Node 24.22.1(undici 7.30.1)로 잰 값이다.
#[tokio::test]
async fn transfer_encoding_follows_undici_form_data() {
    let cte = "Content-Transfer-Encoding: base64\r\n";
    let cases: [(&str, &[u8], &str); 30] = [
        (cte, b"iVBORw0KGgo=", "89504e470d0a1a0a"),
        (
            "content-transfer-encoding: BASE64\r\n",
            b"iVBORw0KGgo=",
            "6956424f5277304b47676f3d",
        ),
        ("Content-Transfer-Encoding: Base64\r\n", b"QUJD", "51554a44"),
        ("Content-Transfer-Encoding:  base64 \r\n", b"QUJD", "414243"),
        (
            "Content-Transfer-Encoding:\tbase64\t\r\n",
            b"QUJD",
            "414243",
        ),
        (
            "Content-Transfer-Encoding: base64 \t \r\n",
            b"QUJD",
            "414243",
        ),
        ("Content-Transfer-Encoding:base64\r\n", b"QUJD", "414243"),
        (
            "Content-Transfer-Encoding: base 64\r\n",
            b"QUJD",
            "51554a44",
        ),
        (cte, b"QU JD\r\nRA==", "41424344"),
        (cte, b"QUJ", "4142"),
        (cte, b"QQ", "41"),
        (cte, b"Q", ""),
        (cte, b"QU=JD", "41"),
        (cte, b"QUJD=QUJD", "414243"),
        (cte, b"QQ=A", "41"),
        (cte, b"Q===QUJD", ""),
        (cte, b"QU*JD!", "414243"),
        (cte, b"-_-_", "fbffbf"),
        (cte, b"+/+/", "fbffbf"),
        (cte, b"", ""),
        (cte, b"====", ""),
        (cte, b"QUJDRA=", "41424344"),
        (cte, b"\xc3\xa9QUJD", "414243"),
        (cte, b"\x80QUJD", "414243"),
        (cte, b"QUJDQUJD\r\nQUJD", "414243414243414243"),
        (
            "Content-Transfer-Encoding: quoted-printable\r\n",
            b"A=3DB=\r\nC",
            "413d3344423d0d0a43",
        ),
        ("Content-Transfer-Encoding: 7bit\r\n", b"QUJD", "51554a44"),
        (
            "Content-Transfer-Encoding: base64;x\r\n",
            b"QUJD",
            "51554a44",
        ),
        (
            "Content-Transfer-Encoding: base64\r\nContent-Transfer-Encoding: 8bit\r\n",
            b"QUJD",
            "51554a44",
        ),
        (
            "Content-Transfer-Encoding: 8bit\r\nContent-Transfer-Encoding: base64\r\n",
            b"QUJD",
            "414243",
        ),
    ];
    for (headers, body, expected) in cases {
        assert_eq!(
            decoded(headers, body).await,
            expected,
            "{headers:?} {body:?}"
        );
    }
}

//! spec D11의 공통 HTTP 계층.

use std::{
    any::Any,
    convert::Infallible,
    error::Error,
    pin::Pin,
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes, HttpBody},
    error_handling::HandleErrorLayer,
    extract::{DefaultBodyLimit, FromRequest, MatchedPath, Request},
    http::{HeaderMap, HeaderName, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use futures_util::{future::poll_fn as future_poll_fn, stream::poll_fn};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use tower::{BoxError, ServiceBuilder, timeout::TimeoutLayer};
use tower_http::{catch_panic::CatchPanicLayer, trace::TraceLayer};
use tracing::Span;
use uuid::Uuid;

use crate::ApiProblem;

const X_REQUEST_ID: HeaderName = HeaderName::from_static("x-request-id");

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const JSON_BODY_MAX: usize = 2 * 1024 * 1024;
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(30);
/// 응답 뒤 남은 업로드 본문을 버리며 읽는 시간 한도.
const DRAIN_TIMEOUT: Duration = Duration::from_secs(5);

/// 일반 API 라우트: 요청 ID, 추적, 패닉 500, 30초 타임아웃 504, JSON 본문 2 MiB.
pub fn standard<S>(router: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    common(
        router.layer(DefaultBodyLimit::max(JSON_BODY_MAX)).layer(
            ServiceBuilder::new()
                .layer(HandleErrorLayer::new(timed_out))
                .layer(TimeoutLayer::new(REQUEST_TIMEOUT)),
        ),
    )
}

/// 업로드 라우트: 공통 타임아웃과 2 MiB 대신 TS 업로드 계약을 쓴다
/// (`packages/server/http.ts` `boundedFormData`). 이 계층은 본문을 `body_max`로 제한하고
/// 한도를 요청 extension에 둔다. 본문은 읽지 않는다. 핸들러가 Origin과 인증을 확인한 뒤
/// [`BoundedMultipart`]로 읽고, 30초 한도(503 `RETRY`)는 그때부터 센다(TS route.ts:29-37).
/// 응답은 바로 보내고, 핸들러가 다 읽지 않은 본문은 배경에서 `body_max`까지, 5초 안에서만 버리며
/// 읽은 뒤 버린다(연결 닫기).
pub fn upload<S>(router: Router<S>, file_max: usize, body_max: usize) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    let limits = UploadLimits { file_max, body_max };
    common(
        router
            .layer(DefaultBodyLimit::disable())
            .layer(middleware::from_fn(move |request: Request, next: Next| {
                bounded_upload(limits, request, next)
            })),
    )
}

tokio::task_local! {
    static REQUEST_ID: Uuid;
}

/// 처리 중인 요청의 ID. [`standard`], [`upload`] 계층 밖이면 `None`이다.
/// 응답 헤더 `x-request-id`, 추적 span, 오류 본문 `correlationId`가 이 값을 쓴다.
pub fn request_id() -> Option<Uuid> {
    REQUEST_ID.try_with(|id| *id).ok()
}

/// 요청 ID 범위를 이어 받는 tokio 작업. 클라이언트가 끊겨 핸들러가 버려져도 끝까지 해야 하는 일
/// (Node처럼 저장 뒤 insert와 실패 정리)에 쓴다. 작업 안에서 만든 [`ApiProblem`]도 같은 `correlationId`다.
pub fn spawn_in_request<F>(future: F) -> tokio::task::JoinHandle<F::Output>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    match request_id() {
        Some(id) => tokio::spawn(REQUEST_ID.scope(id, future)),
        None => tokio::spawn(future),
    }
}

fn common<S>(router: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    router.layer(
        ServiceBuilder::new()
            .layer(middleware::from_fn(with_request_id))
            .layer(TraceLayer::new_for_http().make_span_with(request_span))
            .layer(CatchPanicLayer::custom(panicked)),
    )
}

/// TS처럼 요청마다 서버가 새 UUID를 만든다. 클라이언트가 보낸 `x-request-id`는 덮어쓴다.
async fn with_request_id(mut request: Request, next: Next) -> Response {
    let id = Uuid::new_v4();
    let value = HeaderValue::from_str(&id.to_string()).unwrap_or(HeaderValue::from_static(""));
    request.headers_mut().insert(X_REQUEST_ID, value.clone());
    let mut response = REQUEST_ID.scope(id, next.run(request)).await;
    response.headers_mut().insert(X_REQUEST_ID, value);
    response
}

fn request_span(request: &Request) -> Span {
    // 질의 문자열과 경로 매개변수의 인증 코드, 식별자를 로그에 남기지 않는다.
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unmatched", MatchedPath::as_str);
    let id = request
        .headers()
        .get(X_REQUEST_ID)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    tracing::info_span!(
        "request",
        method = %request.method(),
        uri = %route,
        version = ?request.version(),
        request_id = %id,
    )
}

async fn timed_out(error: BoxError) -> ApiProblem {
    if error.is::<tower::timeout::error::Elapsed>() {
        ApiProblem::new(
            StatusCode::GATEWAY_TIMEOUT,
            "TIMEOUT",
            "요청 처리 시간이 초과됐습니다",
        )
    } else {
        ApiProblem::internal()
    }
}

fn panicked(_: Box<dyn Any + Send + 'static>) -> Response {
    let problem = ApiProblem::internal();
    tracing::error!(correlation_id = %problem.correlation_id, "request_panicked");
    problem.into_response()
}

#[derive(Clone, Copy)]
struct UploadLimits {
    file_max: usize,
    body_max: usize,
}

/// 핸들러가 읽는 요청 본문과 계층이 남은 본문을 버릴 때 함께 쓰는 원본, 지금까지 읽은 바이트 수.
struct SharedBody {
    body: Body,
    read: usize,
}

type Shared = Arc<Mutex<SharedBody>>;

/// 원본 본문의 다음 데이터 조각. 잠금은 poll 동안만 잡는다.
fn poll_shared(shared: &Shared, cx: &mut Context<'_>) -> Poll<Option<Result<Bytes, axum::Error>>> {
    let Ok(mut shared) = shared.lock() else {
        return Poll::Ready(None);
    };
    loop {
        match Pin::new(&mut shared.body).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                if let Ok(data) = frame.into_data() {
                    shared.read += data.len();
                    return Poll::Ready(Some(Ok(data)));
                }
            }
            Poll::Ready(Some(Err(error))) => return Poll::Ready(Some(Err(error))),
            Poll::Ready(None) => return Poll::Ready(None),
            Poll::Pending => return Poll::Pending,
        }
    }
}

async fn bounded_upload(limits: UploadLimits, mut request: Request, next: Next) -> Response {
    request.extensions_mut().insert(limits);
    let (parts, body) = request.into_parts();
    let shared: Shared = Arc::new(Mutex::new(SharedBody { body, read: 0 }));
    let reader = Arc::clone(&shared);
    let body = Body::from_stream(poll_fn(move |cx| poll_shared(&reader, cx)));
    let request = Request::from_parts(parts, Body::new(Limited::new(body, limits.body_max)));
    let response = next.run(request).await;
    tokio::spawn(drain(shared, limits.body_max));
    response
}

/// 핸들러가 본문을 다 읽기 전에 응답했으면(401, 403, 413) 남은 본문을 버리며 읽는다. 읽지 않고 닫으면
/// 앞단 프록시(Caddy)가 본문을 쓰다 끊겨 502가 된다. 이미 읽은 것을 포함해 `cap` 바이트(조각 단위)까지,
/// [`DRAIN_TIMEOUT`] 안에서만 읽고 본문을 버린다. 본문이 남아 있으면 hyper가 연결을 닫는다.
/// Node http 서버도 응답 뒤 도착한 본문을 읽고 닫는다. 한도를 넘는 본문은 잘리므로 앞단이 502를 낼 수 있다.
async fn drain(shared: Shared, cap: usize) {
    let read = async {
        loop {
            let read = shared.lock().map_or(cap, |shared| shared.read);
            if read >= cap {
                break;
            }
            match future_poll_fn(|cx| poll_shared(&shared, cx)).await {
                Some(Ok(_)) => {}
                _ => break,
            }
        }
    };
    let _ = tokio::time::timeout(DRAIN_TIMEOUT, read).await;
}

fn too_large() -> ApiProblem {
    ApiProblem::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "FILE_TOO_LARGE",
        "파일은 5 MiB 이하여야 합니다",
    )
}

fn is_length_limit(error: &(dyn Error + 'static)) -> bool {
    let mut current = Some(error);
    while let Some(error) = current {
        if error.is::<LengthLimitError>() {
            return true;
        }
        current = error.source();
    }
    false
}

/// multipart 요청의 한 필드.
pub struct UploadField {
    pub name: Option<String>,
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    pub bytes: Bytes,
}

/// [`upload`] 계층의 한도 안에서 읽은 multipart 본문. Origin과 인증 추출기 뒤에 둔다.
/// 형식이 multipart가 아니면 422, 본문이나 파일이 한도를 넘으면 413 `FILE_TOO_LARGE`.
pub struct BoundedMultipart {
    pub fields: Vec<UploadField>,
    /// 업로드 시간 한도(본문을 읽기 시작한 때부터 30초). TS route.ts:29-32 `AbortSignal.timeout(30_000)`처럼
    /// 본문 읽기와 저장(put)의 쓰기에 쓴다.
    pub deadline: tokio::time::Instant,
}

impl<S> FromRequest<S> for BoundedMultipart
where
    S: Send + Sync,
{
    type Rejection = ApiProblem;

    async fn from_request(request: Request, _: &S) -> Result<Self, Self::Rejection> {
        let deadline = tokio::time::Instant::now() + UPLOAD_TIMEOUT;
        let limits = *request.extensions().get::<UploadLimits>().ok_or_else(|| {
            tracing::error!("upload_route_without_layer");
            ApiProblem::internal()
        })?;
        let content_type = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.starts_with("multipart/form-data;"))
            .ok_or_else(|| ApiProblem::invalid("파일 요청 형식이 올바르지 않습니다"))?;
        // boundary가 없으면 TS `formData()`가 실패해 500이다. 본문 한도 판정은 그 전에 한다.
        let boundary = multer::parse_boundary(content_type).ok();
        let declared = request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok());
        if declared.is_some_and(|length| length > limits.body_max) {
            return Err(too_large());
        }
        let bytes = tokio::time::timeout_at(deadline, request.into_body().collect())
            .await
            .map_err(|_| {
                ApiProblem::new(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "RETRY",
                    "업로드 시간이 초과됐습니다",
                )
            })?
            .map_err(|error| {
                if is_length_limit(&error) {
                    too_large()
                } else {
                    ApiProblem::internal()
                }
            })?
            .to_bytes();
        let boundary = boundary.ok_or_else(ApiProblem::internal)?;
        let mut multipart = multer::Multipart::new(
            futures_util::stream::iter([Ok::<Bytes, Infallible>(bytes)]),
            boundary,
        );
        let mut fields = Vec::new();
        // 형식 오류는 TS `formData()` 실패와 같이 500으로 둔다.
        while let Some(mut field) = multipart
            .next_field()
            .await
            .map_err(|_| ApiProblem::internal())?
        {
            let (name, file_name, content_type) =
                form_data_headers(field.headers()).ok_or_else(ApiProblem::internal)?;
            let base64 = is_base64(field.headers());
            let mut data = Vec::new();
            while let Some(chunk) = field.chunk().await.map_err(|_| ApiProblem::internal())? {
                data.extend_from_slice(&chunk);
                if file_name.is_some() && data.len() > limits.file_max {
                    return Err(too_large());
                }
            }
            if base64 {
                data = node_base64(&data);
            }
            fields.push(UploadField {
                name: Some(name),
                file_name,
                content_type,
                bytes: Bytes::from(data),
            });
        }
        Ok(Self { fields, deadline })
    }
}

/// part 머리글의 (name, filename, File type). Node fetch `formData()`(undici 7.29.1
/// `parseMultipartFormDataHeaders`, `parseContentDispositionAttribute`)와 `File` 생성자의 type 정리를
/// 따른다. multer는 본문을 part로 나누는 데만 쓴다. 형식 오류는 `None`(TS는 TypeError, 500)이다.
/// filename이 없는 part는 문자열 항목이라 type이 없다.
fn form_data_headers(headers: &HeaderMap) -> Option<(String, Option<String>, Option<String>)> {
    let (name, file_name) =
        content_disposition(headers.get(header::CONTENT_DISPOSITION)?.as_bytes())?;
    let Some(file_name) = file_name else {
        return Some((name, None, None));
    };
    let content_type = match headers.get(header::CONTENT_TYPE) {
        None => "text/plain".to_owned(),
        Some(value) => {
            let bytes = value.as_bytes().trim_ascii_end();
            if bytes.iter().all(|byte| (0x20..=0x7e).contains(byte)) {
                String::from_utf8_lossy(bytes).to_ascii_lowercase()
            } else {
                String::new()
            }
        }
    };
    Some((name, Some(file_name), Some(content_type)))
}

/// undici `parseMultipartFormDataHeaders`: 마지막 `content-transfer-encoding` 값에서 앞뒤 공백과 탭을 뺀 것이
/// 정확히 `base64`이면 본문을 푼다. 다른 값(quoted-printable, 7bit 등)은 그대로 둔다.
fn is_base64(headers: &HeaderMap) -> bool {
    headers
        .get_all("content-transfer-encoding")
        .iter()
        .next_back()
        .is_some_and(|value| {
            let mut value = value.as_bytes();
            while let [b' ' | b'\t', rest @ ..] = value {
                value = rest;
            }
            while let [rest @ .., b' ' | b'\t'] = value {
                value = rest;
            }
            value == b"base64"
        })
}

/// Node `Buffer.from(text, "base64")`(undici가 base64 part에 쓴다): 표준과 URL-safe 문자를 받고, 다른 문자는
/// 건너뛰며, `=`에서 멈추고, 끝의 2, 3문자 묶음은 1, 2바이트가 된다. UTF-8 아닌 바이트는 U+FFFD가 되어 건너뛰므로
/// 바이트 단위로 읽어도 같다.
fn node_base64(input: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3);
    let mut group = [0u8; 4];
    let mut count = 0;
    for byte in input {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        group[count] = value;
        count += 1;
        if count == 4 {
            out.extend([
                (group[0] << 2) | (group[1] >> 4),
                (group[1] << 4) | (group[2] >> 2),
                (group[2] << 6) | group[3],
            ]);
            count = 0;
        }
    }
    if count >= 2 {
        out.push((group[0] << 2) | (group[1] >> 4));
    }
    if count == 3 {
        out.push((group[1] << 4) | (group[2] >> 2));
    }
    out
}

/// undici `isToken`: ASCII에서 제어 문자, 공백, 탭, `isTSpecial`(중괄호는 들지 않는다)을 뺀 것.
fn is_token(byte: u8) -> bool {
    byte > 31 && byte < 127 && !b"()<>@,;:\\\"/[]?= \t".contains(&byte)
}

fn take<'a>(input: &'a [u8], position: &mut usize, keep: impl Fn(u8) -> bool) -> &'a [u8] {
    let start = *position;
    while input.get(*position).is_some_and(|byte| keep(*byte)) {
        *position += 1;
    }
    &input[start..*position]
}

/// `new TextDecoder()`: 잘못된 UTF-8은 U+FFFD로 바꾸고 맨 앞 BOM을 뺀다.
fn text_decode(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    text.strip_prefix('\u{feff}').unwrap_or(&text).to_owned()
}

/// `content-disposition` 값: form-data 뒤 속성들. filename*가 있으면 순서와 관계없이 그것을 쓴다.
fn content_disposition(value: &[u8]) -> Option<(String, Option<String>)> {
    let mut position = 0;
    if !take(value, &mut position, is_token).eq_ignore_ascii_case(b"form-data") {
        return None;
    }
    let (mut name, mut file_name, mut extended) = (None, None, false);
    while position < value.len() {
        let Some((key, text, is_extended)) = attribute(value, &mut position)? else {
            break;
        };
        if key == "name" {
            name = Some(text);
        } else if key == "filename" && (is_extended || !extended) {
            extended |= is_extended;
            file_name = Some(text);
        }
    }
    // 속성을 더 읽지 못한 자리가 줄 끝이 아니면 undici는 "expected CRLF"로 실패한다.
    (position == value.len()).then_some(())?;
    Some((name?, file_name))
}

type Attribute = Option<(String, String, bool)>;

/// 속성 하나. 더 읽을 속성이 없으면 `Some(None)`, 형식 오류는 `None`.
fn attribute(input: &[u8], position: &mut usize) -> Option<Attribute> {
    if input.get(*position) == Some(&b';') {
        *position += 1;
    }
    take(input, position, |byte| byte == b' ' || byte == b'\t');
    let key = take(input, position, |byte| {
        is_token(byte) && byte != b'=' && byte != b'*'
    });
    if key.is_empty() {
        return Some(None);
    }
    let key = String::from_utf8_lossy(key).to_ascii_lowercase();
    let extended = input.get(*position) == Some(&b'*');
    if extended {
        *position += 1;
    }
    if input.get(*position) != Some(&b'=') {
        return Some(None);
    }
    *position += 1;
    take(input, position, |byte| byte == b' ' || byte == b'\t');
    let text = if extended {
        let raw = take(input, position, |byte| {
            !matches!(byte, b' ' | b'\r' | b'\n' | b';')
        });
        let utf8 = raw.len() >= 5
            && raw[..3].eq_ignore_ascii_case(b"utf")
            && raw[3] == b'-'
            && raw[4] == b'8';
        if !utf8 {
            return None;
        }
        decode_uri_component(&text_decode(raw.get(7..).unwrap_or_default()))?
    } else if input.get(*position) == Some(&b'"') {
        *position += 1;
        let quoted = take(input, position, |byte| {
            !matches!(byte, b'\n' | b'\r' | b'"')
        });
        if input.get(*position) != Some(&b'"') {
            return None;
        }
        *position += 1;
        replace_ignore_case(
            &replace_ignore_case(&text_decode(quoted), "%0A", "\n"),
            "%0D",
            "\r",
        )
        .replace("%22", "\"")
    } else {
        text_decode(take(input, position, |byte| is_token(byte) && byte != b';'))
    };
    Some(Some((key, text, extended)))
}

/// ASCII 대소문자를 무시하는 치환(JS `replace(/%0A/ig, ...)`).
fn replace_ignore_case(text: &str, pattern: &str, with: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.char_indices().map(|(index, _)| index).find(|index| {
        rest.get(*index..*index + pattern.len())
            .is_some_and(|slice| slice.eq_ignore_ascii_case(pattern))
    }) {
        out.push_str(&rest[..index]);
        out.push_str(with);
        rest = &rest[index + pattern.len()..];
    }
    out.push_str(rest);
    out
}

/// JS `decodeURIComponent`. 잘못된 퍼센트 인코딩이나 UTF-8이면 `None`(URIError).
fn decode_uri_component(text: &str) -> Option<String> {
    let hex = |slice: &[u8]| -> Option<u8> {
        match slice {
            [b'%', high, low] if high.is_ascii_hexdigit() && low.is_ascii_hexdigit() => {
                u8::from_str_radix(std::str::from_utf8(&[*high, *low]).ok()?, 16).ok()
            }
            _ => None,
        }
    };
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] != b'%' {
            let next = text[index..].chars().next()?;
            out.push(next);
            index += next.len_utf8();
            continue;
        }
        let lead = hex(bytes.get(index..index + 3)?)?;
        let count = match lead {
            0x00..=0x7f => 0,
            0xc0..=0xdf => 1,
            0xe0..=0xef => 2,
            0xf0..=0xf7 => 3,
            _ => return None,
        };
        let mut octets = vec![lead];
        for step in 1..=count {
            let at = index + 3 * step;
            octets.push(hex(bytes.get(at..at + 3)?)?);
        }
        out.push_str(std::str::from_utf8(&octets).ok()?);
        index += 3 * (count + 1);
    }
    Some(out)
}

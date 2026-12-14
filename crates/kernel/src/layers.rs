//! spec D11의 공통 HTTP 계층.

use std::{any::Any, convert::Infallible, error::Error, time::Duration};

use axum::{
    Router,
    body::{Body, Bytes},
    error_handling::HandleErrorLayer,
    extract::{DefaultBodyLimit, FromRequest, Request},
    http::{HeaderName, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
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
/// 한도를 요청 extension에 두며, 핸들러 전체가 30초를 넘으면 503 `RETRY`를 낸다.
/// 본문은 읽지 않는다. 핸들러가 Origin과 인증을 확인한 뒤 [`BoundedMultipart`]로 읽는다.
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
    let id = request
        .headers()
        .get(X_REQUEST_ID)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default();
    tracing::info_span!(
        "request",
        method = %request.method(),
        uri = %request.uri(),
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

async fn bounded_upload(limits: UploadLimits, mut request: Request, next: Next) -> Response {
    request.extensions_mut().insert(limits);
    let request = request.map(|body| Body::new(Limited::new(body, limits.body_max)));
    match tokio::time::timeout(UPLOAD_TIMEOUT, next.run(request)).await {
        Ok(response) => response,
        Err(_) => ApiProblem::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "RETRY",
            "업로드 시간이 초과됐습니다",
        )
        .into_response(),
    }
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
}

impl<S> FromRequest<S> for BoundedMultipart
where
    S: Send + Sync,
{
    type Rejection = ApiProblem;

    async fn from_request(request: Request, _: &S) -> Result<Self, Self::Rejection> {
        let limits = *request.extensions().get::<UploadLimits>().ok_or_else(|| {
            tracing::error!("upload_route_without_layer");
            ApiProblem::internal()
        })?;
        let boundary = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.starts_with("multipart/form-data;"))
            .and_then(|value| multer::parse_boundary(value).ok())
            .ok_or_else(|| ApiProblem::invalid("파일 요청 형식이 올바르지 않습니다"))?;
        let declared = request
            .headers()
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<usize>().ok());
        if declared.is_some_and(|length| length > limits.body_max) {
            return Err(too_large());
        }
        let bytes = request
            .into_body()
            .collect()
            .await
            .map_err(|error| {
                if is_length_limit(&error) {
                    too_large()
                } else {
                    ApiProblem::internal()
                }
            })?
            .to_bytes();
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
            let name = field.name().map(str::to_owned);
            let file_name = field.file_name().map(str::to_owned);
            let content_type = field.content_type().map(ToString::to_string);
            let mut data = Vec::new();
            while let Some(chunk) = field.chunk().await.map_err(|_| ApiProblem::internal())? {
                data.extend_from_slice(&chunk);
                if file_name.is_some() && data.len() > limits.file_max {
                    return Err(too_large());
                }
            }
            fields.push(UploadField {
                name,
                file_name,
                content_type,
                bytes: Bytes::from(data),
            });
        }
        Ok(Self { fields })
    }
}

//! spec D11의 공통 HTTP 계층.

use std::{any::Any, convert::Infallible, time::Duration};

use axum::{
    Router,
    body::{Body, Bytes},
    error_handling::HandleErrorLayer,
    extract::{DefaultBodyLimit, Request},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
};
use http_body_util::{BodyExt, LengthLimitError, Limited};
use tower::{BoxError, ServiceBuilder, timeout::TimeoutLayer};
use tower_http::{
    catch_panic::CatchPanicLayer,
    request_id::{MakeRequestUuid, PropagateRequestIdLayer, SetRequestIdLayer},
    trace::TraceLayer,
};

use crate::ApiProblem;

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
/// (`packages/server/http.ts` `boundedFormData`). 본문 전체 `body_max`, 파일마다
/// `file_max`를 넘으면 413 `FILE_TOO_LARGE`, 30초를 넘으면 503 `RETRY`.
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

fn common<S>(router: Router<S>) -> Router<S>
where
    S: Clone + Send + Sync + 'static,
{
    router.layer(
        ServiceBuilder::new()
            .layer(SetRequestIdLayer::x_request_id(MakeRequestUuid))
            .layer(TraceLayer::new_for_http())
            .layer(PropagateRequestIdLayer::x_request_id())
            .layer(CatchPanicLayer::custom(panicked)),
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

async fn bounded_upload(limits: UploadLimits, request: Request, next: Next) -> Response {
    let handled = tokio::time::timeout(UPLOAD_TIMEOUT, async move {
        let request = buffer_upload(limits, request).await?;
        Ok::<_, ApiProblem>(next.run(request).await)
    })
    .await;
    match handled {
        Ok(Ok(response)) => response,
        Ok(Err(problem)) => problem.into_response(),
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

/// 본문을 한도 안에서 메모리에 읽고 파일 크기를 확인한 뒤 같은 본문으로 넘긴다.
async fn buffer_upload(limits: UploadLimits, request: Request) -> Result<Request, ApiProblem> {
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
    let (parts, body) = request.into_parts();
    let bytes = Limited::new(body, limits.body_max)
        .collect()
        .await
        .map_err(|error| {
            if error.is::<LengthLimitError>() {
                too_large()
            } else {
                ApiProblem::internal()
            }
        })?
        .to_bytes();
    let mut multipart = multer::Multipart::new(
        futures_util::stream::iter([Ok::<Bytes, Infallible>(bytes.clone())]),
        boundary,
    );
    // 형식 오류는 TS `formData()` 실패와 같이 500으로 둔다.
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| ApiProblem::internal())?
    {
        if field.file_name().is_none() {
            continue;
        }
        let mut size = 0;
        while let Some(chunk) = field.chunk().await.map_err(|_| ApiProblem::internal())? {
            size += chunk.len();
            if size > limits.file_max {
                return Err(too_large());
            }
        }
    }
    Ok(Request::from_parts(parts, Body::from(bytes)))
}

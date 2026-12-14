use axum::{
    body::Bytes,
    extract::{FromRequest, Request},
    http::{HeaderMap, StatusCode, header},
};
use serde::de::DeserializeOwned;

use crate::{ApiProblem, Config};

/// 요청 Origin이 `APP_ORIGIN`과 정확히 같아야 한다(TS `assertSameOrigin`).
pub fn assert_same_origin(headers: &HeaderMap, config: &Config) -> Result<(), ApiProblem> {
    if headers
        .get(header::ORIGIN)
        .is_some_and(|origin| origin.as_bytes() == config.app_origin.as_bytes())
    {
        Ok(())
    } else {
        Err(ApiProblem::forbidden("허용되지 않은 요청 출처입니다"))
    }
}

/// `application/json` 요청 본문(TS `assertJson`). 본문 한도는 `DefaultBodyLimit`를 따른다.
pub struct JsonBody<T>(pub T);

impl<T, S> FromRequest<S> for JsonBody<T>
where
    T: DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = ApiProblem;

    async fn from_request(request: Request, state: &S) -> Result<Self, Self::Rejection> {
        let json = request
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|value| value.as_bytes().starts_with(b"application/json"));
        if !json {
            return Err(ApiProblem::invalid("JSON 요청이 필요합니다"));
        }
        let bytes = Bytes::from_request(request, state)
            .await
            .map_err(|rejection| {
                if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    ApiProblem::new(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "PAYLOAD_TOO_LARGE",
                        "요청 본문은 2 MiB 이하여야 합니다",
                    )
                } else {
                    ApiProblem::invalid("입력값을 확인하세요")
                }
            })?;
        serde_json::from_slice(&bytes)
            .map(Self)
            .map_err(|_| ApiProblem::invalid("입력값을 확인하세요"))
    }
}

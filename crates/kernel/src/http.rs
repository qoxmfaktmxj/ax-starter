use axum::{
    body::Bytes,
    extract::{FromRequest, Request},
    http::{HeaderMap, StatusCode, header},
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use serde_path_to_error::Segment;

use crate::{ApiProblem, Config, validate::validation_problem};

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
/// 필수 필드 누락과 타입 불일치는 Zod와 같이 필드 경로를 담은 422 `details`/`issues`로 바꾼다.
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
        let value: Value = serde_json::from_slice(&bytes)
            .map_err(|_| ApiProblem::invalid("입력값을 확인하세요"))?;
        serde_path_to_error::deserialize(value)
            .map(Self)
            .map_err(|error| {
                let mut path: Vec<Value> = error
                    .path()
                    .iter()
                    .filter_map(|segment| match segment {
                        Segment::Map { key } => Some(Value::from(key.as_str())),
                        Segment::Seq { index } => Some(Value::from(*index)),
                        Segment::Enum { .. } | Segment::Unknown => None,
                    })
                    .collect();
                let message = error.inner().to_string();
                // serde는 누락 필드를 상위 객체 오류로 내므로 필드 이름을 경로에 붙인다.
                if let Some(field) = message
                    .strip_prefix("missing field `")
                    .and_then(|rest| rest.strip_suffix('`'))
                {
                    path.push(Value::from(field));
                }
                validation_problem([(path, message)])
            })
    }
}

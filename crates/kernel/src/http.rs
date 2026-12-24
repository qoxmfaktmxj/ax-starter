//! HTTP 경계 공통 처리. TS `packages/server/http.ts`(`assertSameOrigin`, `assertJson`)와
//! TS W 래퍼(`apps/web/app/api/approval-http.ts` `workspaceRoute`/`documentRoute`)의 본문 읽기.
//!
//! [`read_json_or_null`]은 TS `await request.json().catch(() => null)`과 같다. 다음 본문은 TS와
//! 결과가 다르다(spec이 받아들인 차이).
//! - 숫자 `1e400`(JS는 Infinity로 읽는다), 짝 없는 서로게이트 이스케이프(`"\ud800"`), 잘못된 UTF-8
//!   (JS는 U+FFFD로 바꿔 읽는다), 128단계 이상 중첩(serde_json 재귀 한도, 127단계까지 읽는다)은
//!   serde_json이 거절해 null 본문이 되고, 호출 측 Zod 검사가 422("expected object, received null")를 낸다.
//! - 2 MiB(`layers::standard` 본문 한도)를 넘는 본문은 [`JsonBody`]와 같은 413 `PAYLOAD_TOO_LARGE`다.
//!   Next 라우트에는 한도가 없다.

use axum::{
    body::Bytes,
    extract::{FromRequest, Request},
    http::{HeaderMap, StatusCode, header},
};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use serde_path_to_error::Segment;

use crate::{
    ApiProblem, Config,
    validate::{is_uuid, validation_problem},
};

/// `Object.fromEntries(new URL(request.url).searchParams)`. 같은 이름이 여러 번 오면 마지막 값을 쓴다.
pub fn search_params(query: Option<&str>) -> Map<String, Value> {
    form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
        .collect()
}

/// `new URL(request.url).searchParams.get(name)`. 같은 이름이 여러 번 오면 첫 값이다.
pub fn search_param(query: Option<&str>, name: &str) -> Option<String> {
    form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.into_owned())
}

/// `z.uuid().nullable().parse(searchParams.get(name))`. 키가 없으면 None, UUID가 아니면 422다. 원문을 돌려준다.
pub fn uuid_param(query: Option<&str>, name: &str) -> Result<Option<String>, ApiProblem> {
    match search_param(query, name) {
        Some(value) if !is_uuid(&value) => {
            Err(validation_problem([(vec![], "Invalid UUID".to_owned())]))
        }
        value => Ok(value),
    }
}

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

/// TS `assertJson`: `content-type`이 `application/json`으로 시작하지 않으면 422 "JSON 요청이 필요합니다".
pub fn assert_json(headers: &HeaderMap) -> Result<(), ApiProblem> {
    let json = headers
        .get(header::CONTENT_TYPE)
        .is_some_and(|value| value.as_bytes().starts_with(b"application/json"));
    if json {
        Ok(())
    } else {
        Err(ApiProblem::invalid("JSON 요청이 필요합니다"))
    }
}

fn payload_too_large() -> ApiProblem {
    ApiProblem::new(
        StatusCode::PAYLOAD_TOO_LARGE,
        "PAYLOAD_TOO_LARGE",
        "요청 본문은 2 MiB 이하여야 합니다",
    )
}

/// TS `await request.json().catch(() => null)`: JSON이 아니면 null이다(호출 측 Zod 검사가 422로 거절한다).
/// `Request.json()`처럼 UTF-8 BOM을 빼고 읽는다. TS와 다른 입력은 모듈 문서를 본다.
pub async fn read_json_or_null(request: Request) -> Result<Value, ApiProblem> {
    match Bytes::from_request(request, &()).await {
        Ok(bytes) => {
            let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
            Ok(serde_json::from_slice(text).unwrap_or(Value::Null))
        }
        Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(payload_too_large())
        }
        Err(_) => Ok(Value::Null),
    }
}

/// TS `await request.json()`(catch 없음): JSON이 아니면(빈 본문 포함) TS가 SyntaxError를 던져 500이 되는 자리라
/// 500 `INTERNAL`이다. UTF-8 BOM을 빼고 읽고, 본문 한도와 TS와 다른 입력은 [`read_json_or_null`]과 같다.
pub async fn read_json(request: Request) -> Result<Value, ApiProblem> {
    match Bytes::from_request(request, &()).await {
        Ok(bytes) => {
            let text = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(&bytes);
            serde_json::from_slice(text).map_err(|error| {
                tracing::error!(%error, "request body is not JSON");
                ApiProblem::internal()
            })
        }
        Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(payload_too_large())
        }
        Err(_) => Err(ApiProblem::internal()),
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
        assert_json(request.headers())?;
        let bytes = Bytes::from_request(request, state)
            .await
            .map_err(|rejection| {
                if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
                    payload_too_large()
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

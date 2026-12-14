//! HTTP 경계. TS `apps/web/app/api/employees/[id]/files/route.ts`, `files/[id]/route.ts`,
//! `files/[id]/content/route.ts`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{
    ApiProblem, Config,
    audit::{self, AuditEvent, AuditOutcome},
    http,
    layers::BoundedMultipart,
};
use axum::{
    Json,
    body::{Body, Bytes},
    extract::{FromRequest, Path, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use sqlx::PgPool;
use tokio::io::AsyncReadExt;

use super::service::{self, Deleted, FileRows, Uploaded};
use crate::storage::FsStorage;

// `GET /api/employees/{id}/files`: 인증 뒤 `listEmployeeFiles`.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/employees/{id}/files", tag = "files", operation_id = "listEmployeeFiles",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, body = FileRows), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn list(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<FileRows>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::list(&pool, &actor, &id).await.map(Json)
}

// `POST /api/employees/{id}/files`. TS 순서: 요청 출처 403, 인증, multipart 본문(형식 422, 5 MiB + 32 KiB 413,
// 30초 503은 `layers::upload`), `file` 항목이 파일이 아니면 route가 만든 422, 업로드 201.
#[utoipa::path(post, path = "/api/employees/{id}/files", tag = "files", operation_id = "uploadEmployeeFile",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    request_body(content_type = "multipart/form-data", content = String),
    responses((status = 201, body = Uploaded), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem), (status = 503, body = ApiProblem)))]
pub(super) async fn upload(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<(StatusCode, Json<Uploaded>), ApiProblem> {
    http::assert_same_origin(request.headers(), &config)?;
    let actor = context::resolve(&pool, request.headers(), &config).await?;
    let body = BoundedMultipart::from_request(request, &()).await?;
    // FormData.get("file"): 같은 이름의 첫 항목. 파일이 아니면 route.ts:39-47의 422.
    let deadline = body.deadline;
    let file = body
        .fields
        .into_iter()
        .find(|field| field.name.as_deref() == Some("file"))
        .filter(|field| field.file_name.is_some())
        .ok_or_else(|| ApiProblem::invalid("파일을 선택하세요"))?;
    let uploaded = service::upload(&pool, &config, &actor, &id, file, deadline).await?;
    Ok((StatusCode::CREATED, Json(uploaded)))
}

// `DELETE /api/files/{id}`: 요청 출처 403, 인증, `markFileDeleted`.
#[utoipa::path(delete, path = "/api/files/{id}", tag = "files", operation_id = "deleteEmployeeFile",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, body = Deleted), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn delete(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Deleted>, ApiProblem> {
    http::assert_same_origin(&headers, &config)?;
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::mark_deleted(&pool, &actor, &id).await.map(Json)
}

/// JS `encodeURIComponent`: `A-Z a-z 0-9 - _ . ! ~ * ' ( )` 밖의 UTF-8 바이트를 대문자 `%XX`로 쓴다.
fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(char::from(byte));
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

// `GET /api/files/{id}/content`: 인증, 내려받기 판정, 저장소 열기, `file.download STARTED` 감사(실패하면
// 연 파일을 버린다) 뒤 첨부로 내려준다.
#[utoipa::path(get, path = "/api/files/{id}/content", tag = "files", operation_id = "downloadEmployeeFile",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path)),
    responses((status = 200, content_type = "application/octet-stream", body = Vec<u8>),
        (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn download(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let file = service::authorize_download(&pool, &actor, &id).await?;
    let opened = FsStorage::new(config.file_root.clone())
        .get(&file.object_key)
        .await
        .map_err(|error| {
            tracing::error!(%error, "file storage failed");
            ApiProblem::internal()
        })?;
    let mut event = AuditEvent::new(&actor, "file.download", AuditOutcome::Started);
    event.subject_ids = vec![file.owner_id.to_string()];
    // 감사가 실패하면 `opened`가 여기서 닫힌다(TS `body.destroy()`).
    audit::write_failure(&pool, event).await?;
    let stream = futures_util::stream::try_unfold(opened, |mut opened| async move {
        let mut buffer = vec![0; 64 * 1024];
        let read = opened.read(&mut buffer).await?;
        if read == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        buffer.truncate(read);
        Ok(Some((Bytes::from(buffer), opened)))
    });
    let content_type =
        HeaderValue::from_str(&file.content_type).map_err(|_| ApiProblem::internal())?;
    let disposition = HeaderValue::from_str(&format!(
        "attachment; filename=\"download\"; filename*=UTF-8''{}",
        encode_uri_component(&file.original_name)
    ))
    .map_err(|_| ApiProblem::internal())?;
    Ok((
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_LENGTH, HeaderValue::from(file.size)),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
        ],
        Body::from_stream(stream),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::encode_uri_component;

    /// 기대값은 Node `encodeURIComponent`로 잰 값이다.
    #[test]
    fn encode_uri_component_matches_javascript() {
        assert_eq!(
            encode_uri_component("보고서 abc (최종)!*~'#%&+,=@$[]^`{|}.png"),
            "%EB%B3%B4%EA%B3%A0%EC%84%9C%20abc%20(%EC%B5%9C%EC%A2%85)!*~'%23%25%26%2B%2C%3D%40%24%5B%5D%5E%60%7B%7C%7D.png"
        );
        assert_eq!(encode_uri_component("AZaz09-_.!~*'()"), "AZaz09-_.!~*'()");
        assert_eq!(encode_uri_component("\u{fffd}😀"), "%EF%BF%BD%F0%9F%98%80");
    }
}

//! 사원 첨부와 출력물이 함께 쓰는 내려받기.
use ax_kernel::{
    ApiProblem, Config,
    audit::{self, AuditEvent},
    validate::pg_uuid,
};
use axum::{
    body::{Body, Bytes},
    http::{HeaderValue, header},
    response::{IntoResponse, Response},
};
use sqlx::PgPool;
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::storage::FsStorage;

/// 경로의 id. TS는 원문을 그대로 uuid 열과 비교해 Postgres가 받지 않는 값이면 질의 오류 500이다.
pub(crate) fn path_uuid(raw: &str) -> Result<Uuid, ApiProblem> {
    pg_uuid(raw).ok_or_else(|| {
        tracing::error!("invalid input syntax for type uuid");
        ApiProblem::internal()
    })
}

/// 내려받을 권한을 확인한 파일.
pub(crate) struct Attachment<'a> {
    pub object_key: &'a str,
    pub content_type: &'a str,
    pub size: i64,
    /// `Content-Disposition` 값.
    pub disposition: &'a str,
}

/// 저장소를 열고 `event`(STARTED 감사)를 쓴 뒤 첨부로 내려준다.
/// 감사가 실패하면 연 파일을 버린다(TS `body.destroy()`).
pub(crate) async fn respond(
    pool: &PgPool,
    config: &Config,
    event: AuditEvent,
    file: Attachment<'_>,
) -> Result<Response, ApiProblem> {
    let opened = FsStorage::new(config.file_root.clone())
        .get(file.object_key)
        .await
        .map_err(|error| {
            tracing::error!(%error, "file storage failed");
            ApiProblem::internal()
        })?;
    audit::write_failure(pool, event).await?;
    let stream = futures_util::stream::try_unfold(opened, |mut opened| async move {
        let mut buffer = vec![0; 64 * 1024];
        let read = opened.read(&mut buffer).await?;
        if read == 0 {
            return Ok::<_, std::io::Error>(None);
        }
        buffer.truncate(read);
        Ok(Some((Bytes::from(buffer), opened)))
    });
    let value = |text| HeaderValue::from_str(text).map_err(|_| ApiProblem::internal());
    Ok((
        [
            (header::CONTENT_TYPE, value(file.content_type)?),
            (header::CONTENT_LENGTH, HeaderValue::from(file.size)),
            (header::CONTENT_DISPOSITION, value(file.disposition)?),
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

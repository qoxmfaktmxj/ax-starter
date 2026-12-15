//! TS `packages/server/files/service.ts`.

use ax_auth::policy::can;
use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    db::db_error,
    layers::{self, UploadField},
    validate::pg_uuid,
};
use ax_org::employees::{get_employee, path_id};
use axum::http::StatusCode;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::storage::{FsStorage, new_object_key};

/// service.ts:12-13 fixture 프로필에서만 검사를 면제하는 시험 파일(`tests/fixtures/local-allowed.png`)의 sha256.
const FIXTURE_HASH: &str = "d56519cbd3a1f830e3174bf4a0b5ce369f3ef5c389cd3e09b4b367ac5e3dd243";
/// service.ts:14.
const MAX_SIZE: usize = 5 * 1024 * 1024;
const PNG_MAGIC: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

// OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = UploadedFile)]
pub(super) struct Uploaded {
    file_id: Uuid,
    state: &'static str,
    scan_status: &'static str,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeFile)]
pub(super) struct FileRow {
    id: Uuid,
    original_name: String,
    size: i64,
    content_type: String,
    state: String,
    scan_status: String,
    #[schema(format = DateTime)]
    created_at: String,
}

#[derive(Serialize, ToSchema)]
#[schema(as = EmployeeFiles)]
pub(super) struct FileRows {
    rows: Vec<FileRow>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = FileDeletion)]
pub(super) struct Deleted {
    state: String,
}

/// 내려받기를 허가한 파일.
pub(super) struct Download {
    pub owner_id: Uuid,
    pub object_key: String,
    pub content_type: String,
    pub size: i64,
    pub original_name: String,
}

/// 바이러스 검사 결과(service.ts:186).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanVerdict {
    Clean,
    Failed,
    Infected,
}

/// 경로의 첨부 id. 파일 조회에서 형식 오류가 난다.
fn file_id(raw: &str) -> Result<Uuid, ApiProblem> {
    pg_uuid(raw).ok_or_else(|| {
        tracing::error!("invalid input syntax for type uuid");
        ApiProblem::internal()
    })
}

fn storage_error(error: &std::io::Error) -> ApiProblem {
    tracing::error!(%error, "file storage failed");
    ApiProblem::internal()
}

/// service.ts:29-32 경로 구분자, C0/C1 제어 문자, 따옴표, 세미콜론을 빼고 UTF-16 200단위로 자른다.
/// 서로게이트 쌍 가운데서 잘리면 JS 문자열을 DB에 쓸 때처럼 U+FFFD가 된다.
fn sanitize(name: &str) -> String {
    let mut out = String::new();
    let mut units = 0;
    for ch in name.chars().filter(
        |ch| !matches!(ch, '\\' | '/' | '"' | ';' | '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}'),
    ) {
        let width = ch.len_utf16();
        if units + width > 200 {
            if units < 200 {
                out.push('\u{fffd}');
            }
            break;
        }
        out.push(ch);
        units += width;
    }
    out
}

/// service.ts:16 `uploadEmployeeFile`.
pub(super) async fn upload(
    pool: &PgPool,
    config: &Config,
    actor: &Actor,
    raw_employee: &str,
    file: UploadField,
    deadline: tokio::time::Instant,
) -> Result<Uploaded, ApiProblem> {
    if !can(actor, Permission::FileUpload) {
        return Err(ApiProblem::forbidden("첨부 권한이 없습니다"));
    }
    let employee = path_id(actor, raw_employee)?;
    get_employee(pool, actor, employee, false).await?;
    let bytes = file.bytes;
    if bytes.is_empty() || bytes.len() > MAX_SIZE {
        return Err(ApiProblem::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            "FILE_TOO_LARGE",
            "파일은 5 MiB 이하여야 합니다",
        ));
    }
    let filename = sanitize(file.file_name.as_deref().unwrap_or_default());
    let content_type = file.content_type.unwrap_or_default();
    let lower = filename.to_lowercase();
    let is_png = lower.ends_with(".png") && content_type == "image/png";
    let is_pdf = lower.ends_with(".pdf") && content_type == "application/pdf";
    if !is_png && !is_pdf {
        return Err(ApiProblem::invalid(
            "PNG 또는 PDF 파일만 업로드할 수 있습니다",
        ));
    }
    let valid = if is_png {
        bytes.starts_with(&PNG_MAGIC)
    } else {
        bytes.starts_with(b"%PDF-")
    };
    if !valid {
        return Err(ApiProblem::invalid("파일 형식이 올바르지 않습니다"));
    }

    let id = Uuid::new_v4();
    let storage = FsStorage::new(config.file_root.clone());
    let fixture = config.is_fixture();
    let (pool, actor, raw_employee) = (pool.clone(), actor.clone(), raw_employee.to_owned());
    // 요청이 끊겨 이 핸들러가 버려져도 저장, insert, insert 실패 뒤 객체 삭제는 따로 끝까지 한다(Node 핸들러처럼).
    // 그래서 게시된 객체에는 언제나 첨부 행이 있다. 업로드 시간 한도는 TS처럼 저장의 쓰기에만 건다.
    let stored = layers::spawn_in_request(async move {
        let object_key = new_object_key(id);
        let stored = storage
            .put_until(&object_key, &bytes[..], bytes.len() as u64, Some(deadline))
            .await
            .map_err(|error| storage_error(&error))?;
        let waived = fixture && stored.sha256 == FIXTURE_HASH;
        let inserted = insert(
            &pool,
            &actor,
            &raw_employee,
            InsertFile {
                id,
                owner_id: employee,
                name: &filename,
                size: stored.size,
                content_type: &content_type,
                sha256: &stored.sha256,
                object_key: &object_key,
                waived,
            },
        )
        .await;
        if let Err(error) = inserted {
            storage
                .delete(&object_key)
                .await
                .map_err(|error| storage_error(&error))?;
            return Err(error);
        }
        Ok(waived)
    })
    .await;
    let waived = stored.map_err(|error| {
        tracing::error!(%error, "file_upload_task_failed");
        ApiProblem::internal()
    })??;
    Ok(Uploaded {
        file_id: id,
        state: if waived { "AVAILABLE" } else { "QUARANTINED" },
        scan_status: if waived { "WAIVED" } else { "NOT_SCANNED" },
    })
}

struct InsertFile<'a> {
    id: Uuid,
    owner_id: Uuid,
    name: &'a str,
    size: u64,
    content_type: &'a str,
    sha256: &'a str,
    object_key: &'a str,
    waived: bool,
}

/// service.ts:55-82 첨부 행과 `file.upload` 감사(대상은 경로의 사원 id 원문)를 한 트랜잭션에 쓴다.
async fn insert(
    pool: &PgPool,
    actor: &Actor,
    raw_employee: &str,
    file: InsertFile<'_>,
) -> Result<(), ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query_file!(
        "src/files/sql/insert.sql",
        file.id,
        file.owner_id,
        file.name,
        i64::try_from(file.size).map_err(|_| ApiProblem::internal())?,
        file.content_type,
        file.sha256,
        file.object_key,
        file.waived
    )
    .execute(&mut *tx)
    .await
    .map_err(|error| db_error(&error))?;
    let mut event = AuditEvent::new(actor, "file.upload", AuditOutcome::Success);
    event.subject_ids = vec![raw_employee.to_owned()];
    audit::write(&mut tx, event).await?;
    tx.commit().await.map_err(|error| db_error(&error))
}

/// service.ts:94 `listEmployeeFiles`.
pub(super) async fn list(
    pool: &PgPool,
    actor: &Actor,
    raw_employee: &str,
) -> Result<FileRows, ApiProblem> {
    if !can(actor, Permission::FileDownload) {
        return Err(ApiProblem::forbidden("첨부 조회 권한이 없습니다"));
    }
    let employee = path_id(actor, raw_employee)?;
    get_employee(pool, actor, employee, false).await?;
    let rows = sqlx::query_file_as!(FileRow, "src/files/sql/list.sql", employee)
        .fetch_all(pool)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(FileRows { rows })
}

/// 사원 첨부 행을 찾고 그 사원의 행 범위를 확인한다(service.ts:122-129, :143-150).
async fn employee_file(
    pool: &PgPool,
    actor: &Actor,
    raw_id: &str,
) -> Result<FileRecord, ApiProblem> {
    let id = file_id(raw_id)?;
    let file = sqlx::query_file_as!(FileRecord, "src/files/sql/file.sql", id)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?
        .filter(|file| file.owner_kind == "EMPLOYEE")
        .ok_or_else(|| ApiProblem::not_found("첨부를 찾을 수 없습니다"))?;
    get_employee(pool, actor, file.owner_id, false).await?;
    Ok(file)
}

struct FileRecord {
    id: Uuid,
    owner_kind: String,
    owner_id: Uuid,
    original_name: String,
    size: i64,
    content_type: String,
    object_key: String,
    state: String,
    row_version: i32,
    deleted: bool,
    permitted_scan: bool,
}

/// service.ts:120 `authorizeFileDownload`.
pub(super) async fn authorize_download(
    pool: &PgPool,
    actor: &Actor,
    raw_id: &str,
) -> Result<Download, ApiProblem> {
    if !can(actor, Permission::FileDownload) {
        return Err(ApiProblem::forbidden("다운로드 권한이 없습니다"));
    }
    let file = employee_file(pool, actor, raw_id).await?;
    if file.state != "AVAILABLE" || !file.permitted_scan || file.deleted {
        return Err(ApiProblem::forbidden("다운로드할 수 없는 파일입니다"));
    }
    Ok(Download {
        owner_id: file.owner_id,
        object_key: file.object_key,
        content_type: file.content_type,
        size: file.size,
        original_name: file.original_name,
    })
}

/// service.ts:141 `markFileDeleted`. 읽은 행 버전으로만 바꾸고 0행이면 409다.
pub(super) async fn mark_deleted(
    pool: &PgPool,
    actor: &Actor,
    raw_id: &str,
) -> Result<Deleted, ApiProblem> {
    if !can(actor, Permission::FileDelete) {
        return Err(ApiProblem::forbidden("삭제 권한이 없습니다"));
    }
    let file = employee_file(pool, actor, raw_id).await?;
    if file.state == "DELETE_PENDING" || file.state == "DELETED" {
        return Ok(Deleted { state: file.state });
    }
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query_file_scalar!("src/files/sql/delete.sql", file.id, file.row_version)
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| {
            ApiProblem::conflict("파일 상태가 변경됐습니다. 다시 시도하세요", "CONFLICT")
        })?;
    let mut event = AuditEvent::new(actor, "file.delete", AuditOutcome::Success);
    event.subject_ids = vec![file.owner_id.to_string()];
    audit::write(&mut tx, event).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(Deleted {
        state: "DELETE_PENDING".to_owned(),
    })
}

/// service.ts:184 `applyFileScanResult`. 검사 대기 중인 격리 파일이면 결과를 쓰고 `true`다.
/// 삭제됐거나 이미 결과가 있으면 `false`다(Phase 9 worker).
pub async fn apply_scan_result(
    pool: &PgPool,
    id: Uuid,
    verdict: ScanVerdict,
) -> Result<bool, ApiProblem> {
    let (state, scan_status) = match verdict {
        ScanVerdict::Clean => ("AVAILABLE", "CLEAN"),
        ScanVerdict::Failed => ("QUARANTINED", "FAILED"),
        ScanVerdict::Infected => ("QUARANTINED", "INFECTED"),
    };
    let updated = sqlx::query_file_scalar!("src/files/sql/scan.sql", id, state, scan_status)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(updated.is_some())
}

#[cfg(test)]
mod tests {
    use super::sanitize;

    #[test]
    fn sanitize_matches_service_regex_and_utf16_slice() {
        assert_eq!(
            sanitize("a\\b/c\"d;e\u{0}\u{1f}\u{7f}\u{9f}\u{a0}f.png"),
            "abcde\u{a0}f.png"
        );
        assert_eq!(sanitize(&"가".repeat(250)), "가".repeat(200));
        // 서로게이트 쌍(UTF-16 2단위)이 200번째 단위에서 잘린다.
        assert_eq!(
            sanitize(&format!("{}😀.png", "a".repeat(199))),
            format!("{}\u{fffd}", "a".repeat(199))
        );
    }
}

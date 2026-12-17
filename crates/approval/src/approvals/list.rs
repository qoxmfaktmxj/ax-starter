//! TS `packages/server/approvals/service.ts:203-285` `ownerGrants`, `eligibleEmployee`, `listApprovals`.

use crate::policy;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    time::js_iso_string,
    write,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

/// TS `ApprovalBox`(`packages/contracts/approvals.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalBox {
    /// 내가 올린 신청.
    Mine,
    /// 내 결재 차례인 신청.
    Pending,
    /// 내가 처리한 신청.
    Processed,
}

/// TS `listApprovals`의 `pageSize: 3 | 20`. 홈 미리보기는 3, 결재함은 20이다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalPageSize {
    Three,
    Twenty,
}

impl ApprovalPageSize {
    fn rows(self) -> i64 {
        match self {
            Self::Three => 3,
            Self::Twenty => 20,
        }
    }
}

// `ApprovalSummary`. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalSummary {
    pub id: Uuid,
    pub receipt: String,
    pub status: String,
    pub row_version: i32,
    pub kind: String,
    pub title: String,
    pub applicant: String,
    pub organization: String,
    #[schema(format = DateTime)]
    pub submitted_at: String,
    #[schema(required)]
    pub current_step: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalPage {
    pub rows: Vec<ApprovalSummary>,
    pub has_next: bool,
}

/// service.ts:203-207 `ownerGrants`(신청 유형별 소유자 조회 권한), 선언 순서 그대로.
const OWNER_GRANTS: [(&str, Permission); 2] = [
    ("education", Permission::EducationDraft),
    ("purchase", Permission::PurchaseRequest),
];

/// service.ts:208-212 `ownedKinds`.
pub(super) fn owned_kinds(session: &Actor, current: &Actor) -> Vec<String> {
    OWNER_GRANTS
        .iter()
        .filter(|(_, permission)| write::has(session, current, *permission))
        .map(|(kind, _)| (*kind).to_owned())
        .collect()
}

pub(super) struct Eligible {
    pub id: Uuid,
    pub org_id: Uuid,
}

/// service.ts:213-232 `eligibleEmployee(tx, actor)`.
pub(super) async fn eligible_employee(
    tx: &mut Tx,
    current: &Actor,
    writing: bool,
) -> Result<Option<Eligible>, ApiProblem> {
    let (Some(employee_id), Some(org_id)) = (current.employee_id, current.org_id) else {
        return Ok(None);
    };
    if writing {
        return sqlx::query_as!(
            Eligible,
            "SELECT id, org_id FROM employees WHERE id=$1 AND org_id=$2 AND status='ACTIVE' AND deleted_at IS NULL FOR SHARE",
            employee_id,
            org_id
        )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error));
    }
    sqlx::query_file_as!(
        Eligible,
        "src/approvals/sql/list/eligible.sql",
        employee_id,
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

/// 두 목록 SQL의 같은 열.
struct Row {
    id: Uuid,
    receipt: i64,
    status: String,
    row_version: i32,
    kind: String,
    title: String,
    applicant: String,
    organization: String,
    submitted_ms: i64,
    current_step: Option<String>,
}

/// service.ts:233-241 `summary`. 제출 시각이 JS Date 범위 밖이면 TS `toISOString`이 RangeError를 던지는
/// 자리라 500이다.
fn summary(row: Row) -> Result<ApprovalSummary, ApiProblem> {
    Ok(ApprovalSummary {
        id: row.id,
        receipt: document_number(DocumentKind::ApprovalReceipt, row.receipt),
        status: row.status,
        row_version: row.row_version,
        kind: row.kind,
        title: row.title,
        applicant: row.applicant,
        organization: row.organization,
        submitted_at: js_iso_string(row.submitted_ms).ok_or_else(ApiProblem::internal)?,
        current_step: row.current_step,
    })
}

/// TS `listApprovals`(service.ts:242). REPEATABLE READ 읽기 전용 트랜잭션에서 계정을 잠그지 않고 다시 읽는다
/// (403 "현재 업무 권한을 확인하세요."). `mine`은 소유자 조회 권한이 하나도 없으면 403, 나머지 결재함은
/// approval.decide가 없으면 403이고 결재할 수 있는 사원이 아니면 빈 목록이다.
/// `page`는 1부터 센다(0이면 TS처럼 음수 OFFSET으로 DB 오류 500이다).
pub async fn list(
    pool: &PgPool,
    actor: &Actor,
    mailbox: ApprovalBox,
    page: u32,
    page_size: ApprovalPageSize,
) -> Result<ApprovalPage, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, actor, policy).await?;
    let size = page_size.rows();
    let offset = (i64::from(page) - 1) * size;
    let rows = match mailbox {
        ApprovalBox::Mine => {
            let kinds = owned_kinds(actor, &current);
            if kinds.is_empty() {
                return Err(ApiProblem::forbidden("신청 조회 권한이 없습니다."));
            }
            sqlx::query_file_as!(
                Row,
                "src/approvals/sql/list/mine.sql",
                current.actor_id,
                &kinds,
                offset,
                size + 1
            )
            .fetch_all(&mut *tx)
            .await
        }
        ApprovalBox::Pending | ApprovalBox::Processed => {
            write::require_grant(actor, &current, Permission::ApprovalDecide)?;
            let Some(employee) = eligible_employee(&mut tx, &current, false).await? else {
                tx.commit().await.map_err(|error| db_error(&error))?;
                return Ok(ApprovalPage {
                    rows: Vec::new(),
                    has_next: false,
                });
            };
            sqlx::query_file_as!(
                Row,
                "src/approvals/sql/list/assigned.sql",
                current.actor_id,
                employee.id,
                employee.org_id,
                mailbox == ApprovalBox::Pending,
                offset,
                size + 1
            )
            .fetch_all(&mut *tx)
            .await
        }
    }
    .map_err(|error| db_error(&error))?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let has_next = i64::try_from(rows.len()).map_or(true, |count| count > size);
    let rows = rows
        .into_iter()
        .take(usize::try_from(size).unwrap_or(usize::MAX))
        .map(summary)
        .collect::<Result<_, _>>()?;
    Ok(ApprovalPage { rows, has_next })
}

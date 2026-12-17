//! 공통 결재 상세와 원문을 한 읽기 전용 스냅샷에서 조회한다.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    rules::{DocumentKind, document_number},
    time::js_iso_string,
    write,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    ApprovalResult,
    read::{self, Access, not_found},
};
use crate::{
    education::{EducationSnapshot, education_snapshot},
    ports::{ApprovalSnapshotPort, PurchaseSnapshot},
};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct ApprovalStepView {
    ordinal: i32,
    label: String,
    name: String,
    status: String,
    #[schema(required, format = DateTime)]
    acted_at: Option<String>,
    #[schema(required)]
    reason: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
enum ApprovalAction {
    Withdraw,
    Copy,
    Decide,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApprovalInfo {
    #[schema(required)]
    policy_version: Option<i32>,
    #[serde(flatten)]
    result: ApprovalResult,
    title: String,
    applicant: String,
    organization: String,
    #[schema(format = DateTime)]
    submitted_at: String,
    #[schema(required)]
    current_step: Option<String>,
    #[schema(required, format = DateTime)]
    closed_at: Option<String>,
    allowed_actions: Vec<ApprovalAction>,
    steps: Vec<ApprovalStepView>,
}

#[derive(Serialize, ToSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(super) enum ApprovalDetail {
    Education {
        #[serde(flatten)]
        info: ApprovalInfo,
        education: EducationSnapshot,
    },
    Purchase {
        #[serde(flatten)]
        info: ApprovalInfo,
        purchase: PurchaseSnapshot,
    },
}

fn iso(ms: i64) -> Result<String, ApiProblem> {
    js_iso_string(ms).ok_or_else(ApiProblem::internal)
}

fn info(access: Access) -> Result<ApprovalInfo, ApiProblem> {
    let mut allowed_actions = Vec::new();
    let h = &access.header;
    if access.owner {
        match h.status.as_str() {
            "PENDING" => allowed_actions.push(ApprovalAction::Withdraw),
            "REJECTED" | "WITHDRAWN" => allowed_actions.push(ApprovalAction::Copy),
            _ => {}
        }
    }
    if access.pending().is_some() && h.status == "PENDING" {
        allowed_actions.push(ApprovalAction::Decide);
    }
    let h = access.header;
    Ok(ApprovalInfo {
        policy_version: h.policy_version,
        result: ApprovalResult {
            id: h.id,
            receipt: document_number(DocumentKind::ApprovalReceipt, h.receipt),
            status: h.status,
            row_version: h.row_version,
        },
        title: h.title,
        applicant: h.applicant,
        organization: h.organization,
        submitted_at: iso(h.submitted_ms)?,
        current_step: access
            .line
            .iter()
            .find(|s| s.status == "PENDING")
            .map(|s| s.label.clone()),
        closed_at: h.closed_ms.map(iso).transpose()?,
        allowed_actions,
        steps: access
            .line
            .into_iter()
            .map(|s| {
                Ok(ApprovalStepView {
                    ordinal: s.ordinal,
                    label: s.label,
                    name: s.name,
                    status: s.status,
                    reason: s.reason,
                    acted_at: s.acted_ms.map(iso).transpose()?,
                })
            })
            .collect::<Result<_, ApiProblem>>()?,
    })
}

pub(super) async fn detail(
    pool: &PgPool,
    session: &Actor,
    id: Uuid,
    snapshots: &dyn ApprovalSnapshotPort,
) -> Result<ApprovalDetail, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, crate::policy).await?;
    let access = read::access(&mut tx, session, &actor, id, false).await?;
    let result = match access.header.kind.as_str() {
        "education" => ApprovalDetail::Education {
            info: info(access)?,
            education: education_snapshot(&mut tx, id).await?,
        },
        "purchase" => ApprovalDetail::Purchase {
            info: info(access)?,
            purchase: snapshots.purchase(&mut tx, id).await?,
        },
        _ => return Err(not_found()),
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

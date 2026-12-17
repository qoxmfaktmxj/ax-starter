//! TS `approvals/service.ts`의 transitionApproval. 재전송도 현재 신청/결재 자격을 먼저 확인한다.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{Tx, db_error},
    rules::{DocumentKind, document_number},
    validate::{Fields, expect_object},
    version, write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    ApprovalResult,
    read::{self, Access, not_found},
};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApprovalWithdrawCommand {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(minimum = 1)]
    row_version: i64,
}

#[derive(Serialize, ToSchema)]
#[serde(tag = "decision", rename_all = "UPPERCASE")]
enum ApprovalDecision {
    Approved,
    Rejected {
        #[schema(min_length = 1, max_length = 500)]
        reason: String,
    },
}

#[derive(Serialize, ToSchema)]
pub(super) struct ApprovalDecisionCommand {
    #[serde(flatten)]
    base: ApprovalWithdrawCommand,
    #[serde(flatten)]
    decision: ApprovalDecision,
}

pub(super) enum Command {
    Decision(ApprovalDecisionCommand),
    Withdraw(ApprovalWithdrawCommand),
}

impl Command {
    pub fn parse(body: &Value, deciding: bool) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let decision = object.get("decision").and_then(Value::as_str);
        if deciding && !matches!(decision, Some("APPROVED" | "REJECTED")) {
            f.abort(
                "decision",
                "Invalid discriminator value. Expected 'APPROVED' | 'REJECTED'",
            );
            return f.finish(|| None);
        }
        let request_id = f.uuid("requestId");
        let row_version = f.positive("rowVersion", None);
        let choice = if !deciding {
            f.strict(&["requestId", "rowVersion"]);
            None
        } else if decision == Some("REJECTED") {
            let reason = f.trimmed("reason", 1, 500);
            f.strict(&["requestId", "rowVersion", "decision", "reason"]);
            reason.map(|reason| ApprovalDecision::Rejected { reason })
        } else {
            f.strict(&["requestId", "rowVersion", "decision"]);
            Some(ApprovalDecision::Approved)
        };
        f.finish(|| {
            let base = ApprovalWithdrawCommand {
                request_id: request_id?,
                row_version: row_version?,
            };
            Some(match choice {
                None => Self::Withdraw(base),
                Some(decision) => Self::Decision(ApprovalDecisionCommand { base, decision }),
            })
        })
    }

    fn base(&self) -> &ApprovalWithdrawCommand {
        match self {
            Self::Withdraw(base) => base,
            Self::Decision(cmd) => &cmd.base,
        }
    }

    fn hash_input(&self, raw_id: &str) -> Value {
        // TS는 경로 UUID의 대소문자를 보존하고 Zod 결과 마지막에 action을 덧붙인다.
        let (mut input, action) = match self {
            Self::Decision(cmd) => (json!(cmd), "decision"),
            Self::Withdraw(cmd) => (json!(cmd), "withdraw"),
        };
        input["action"] = json!(action);
        json!({"id": raw_id, "input": input})
    }
}

pub(super) async fn transition(
    pool: &PgPool,
    session: &Actor,
    raw_id: &str,
    id: Uuid,
    cmd: Command,
) -> Result<Value, ApiProblem> {
    let (operation, required): (&str, &[Permission]) = match &cmd {
        Command::Decision(_) => ("approval.decision", &[Permission::ApprovalDecide]),
        Command::Withdraw(_) => ("approval.withdraw", &[]),
    };
    let payload = cmd.hash_input(raw_id);
    let input = &cmd;
    write::authorized_write(
        pool,
        session,
        crate::policy,
        operation,
        required,
        |mut tx, actor| async move {
            let access = match read::access(&mut tx, session, &actor, id, true).await {
                Ok(access) => access,
                Err(e) => return (tx, Err(e)),
            };
            let allowed = match input {
                Command::Decision(_) => access.assigned.is_some(),
                Command::Withdraw(_) => access.owner,
            };
            if !allowed {
                return (tx, Err(not_found()));
            }
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                operation,
                &input.base().request_id,
                &payload,
                &["status", "steps"],
                |mut tx| async move {
                    let result = apply(&mut tx, actor_id, &access, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn apply(
    tx: &mut Tx,
    actor_id: Uuid,
    access: &Access,
    input: &Command,
) -> Result<Value, ApiProblem> {
    let h = &access.header;
    version::check(h.row_version, input.base().row_version)?;
    if h.status != "PENDING" {
        return Err(version::conflict());
    }
    let now = OffsetDateTime::now_utc();
    let mut status = "WITHDRAWN";
    if let Command::Decision(cmd) = input {
        let step = access.pending().ok_or_else(version::conflict)?;
        let (decision, reason) = match &cmd.decision {
            ApprovalDecision::Approved => ("APPROVED", None),
            ApprovalDecision::Rejected { reason } => ("REJECTED", Some(reason.as_str())),
        };
        sqlx::query!(
            "UPDATE approval_steps SET status=$3::text::approval_step_status, acted_at=$4, acted_by=$5, reason=$6
             WHERE request_id=$1 AND ordinal=$2",
            h.id, step.ordinal, decision, now, actor_id, reason,
        )
        .execute(&mut **tx).await.map_err(|e| db_error(&e))?;
        status = decision;
        if status == "APPROVED"
            && let Some(next) = step.ordinal.checked_add(1)
            && access.line.iter().any(|s| s.ordinal == next)
        {
            sqlx::query!(
                "UPDATE approval_steps SET status='PENDING' WHERE request_id=$1 AND ordinal=$2",
                h.id,
                next
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            status = "PENDING";
        }
    }
    if matches!(status, "REJECTED" | "WITHDRAWN") {
        sqlx::query!(
            "UPDATE approval_steps SET status='SKIPPED' WHERE request_id=$1 AND status IN ('PENDING','WAITING')",
            h.id
        ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
    }
    let saved = sqlx::query!(
        r#"UPDATE approval_requests SET status=$2::text::approval_status,row_version=row_version+1,closed_at=$3
           WHERE id=$1 RETURNING id,receipt,status::text AS "status!",row_version"#,
        h.id, status, (status != "PENDING").then_some(now),
    )
    .fetch_one(&mut **tx).await.map_err(|e| db_error(&e))?;
    Ok(json!(ApprovalResult {
        id: saved.id,
        receipt: document_number(DocumentKind::ApprovalReceipt, saved.receipt),
        status: saved.status,
        row_version: saved.row_version,
    }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn hashes_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/approvals.json"
        ))
        .unwrap();
        let mut count = 0;
        for op in fixture["operations"].as_array().unwrap() {
            let deciding = match op["operation"].as_str() {
                Some("approval.decision") => true,
                Some("approval.withdraw") => false,
                _ => continue,
            };
            for case in op["cases"].as_array().unwrap() {
                let cmd = Command::parse(&case["body"], deciding).unwrap();
                let payload = cmd.hash_input(case["ctx"]["id"].as_str().unwrap());
                assert_eq!(command::stringify(&payload), case["serialized"]);
                assert_eq!(command::digest(&payload), case["sha256"]);
                count += 1;
            }
        }
        assert_eq!(count, 3);
    }
}

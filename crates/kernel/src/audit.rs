//! 감사 기록. TS `employees/service.ts:47-63` `writeAudit`과 `approvals/service.ts:154-162`의 성공 감사와 같은 열을 쓴다.

use serde_json::json;
use sqlx::{PgExecutor, PgPool};
use uuid::Uuid;

use crate::{ApiProblem, actor::Actor, db::Tx, db::db_error};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuditOutcome {
    Success,
    Denied,
    Failed,
    /// 처리를 시작했다(TS `writeAudit(ctx, "file.download", "STARTED", ...)`, files/[id]/content/route.ts:17).
    Started,
    /// 결과를 알 수 없다. SMTP가 메일을 받았을 수도 있다(TS mail/service.ts:163-176 `UNKNOWN`).
    Unknown,
}

impl AuditOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Success => "SUCCESS",
            Self::Denied => "DENIED",
            Self::Failed => "FAILED",
            Self::Started => "STARTED",
            Self::Unknown => "UNKNOWN",
        }
    }
}

#[derive(Debug, Clone)]
pub struct AuditEvent {
    pub actor_id: Option<Uuid>,
    pub correlation_id: Uuid,
    pub action: String,
    pub outcome: AuditOutcome,
    pub subject_ids: Vec<String>,
    pub changed_fields: Vec<String>,
    pub source: &'static str,
}

impl AuditEvent {
    /// TS `writeAudit` 기본값과 같다: 대상과 변경 필드는 빈 배열, source는 `web`.
    pub fn new(actor: &Actor, action: &str, outcome: AuditOutcome) -> Self {
        Self {
            actor_id: Some(actor.actor_id),
            correlation_id: actor.correlation_id,
            action: action.to_owned(),
            outcome,
            subject_ids: Vec::new(),
            changed_fields: Vec::new(),
            source: "web",
        }
    }
}

async fn insert<'e>(executor: impl PgExecutor<'e>, event: &AuditEvent) -> Result<(), ApiProblem> {
    sqlx::query!(
        "INSERT INTO audit_events (actor_id, correlation_id, action, outcome, subject_ids, changed_fields, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7)",
        event.actor_id,
        event.correlation_id,
        event.action,
        event.outcome.as_str(),
        json!(event.subject_ids),
        json!(event.changed_fields),
        event.source,
    )
    .execute(executor)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

/// 업무 트랜잭션 안에서 쓴다. 트랜잭션이 롤백되면 함께 사라진다.
pub async fn write(tx: &mut Tx, event: AuditEvent) -> Result<(), ApiProblem> {
    insert(&mut **tx, &event).await
}

/// 업무 트랜잭션을 롤백한 뒤 별도 연결에서 바로 확정한다(TS `writeAudit`이 `db`로 쓰는 것과 같다).
/// 트랜잭션 밖 읽기 감사에도 쓴다.
pub async fn write_failure(pool: &PgPool, event: AuditEvent) -> Result<(), ApiProblem> {
    insert(pool, &event).await
}

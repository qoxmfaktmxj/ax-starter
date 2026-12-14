//! 메일 업무 규칙. TS `packages/server/mail/service.ts`.

use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    layers, lock,
    validate::{is_uuid, validation_problem},
    write::{self, RowLock},
};
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    account::{self, MailAccount},
    dto::{Compose, Delivery, ListQuery, MailBox, MailDetail, MailPage, MailRow, OpenRequest},
    imap, smtp,
};

/// `submitting`이 이보다 오래되면 `unknown`으로 보여 준다(service.ts:24-27).
const SUBMIT_STALE_MS: i64 = 120_000;

fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

/// 발신 기록 한 행(`sentRow` 입력).
struct Sent {
    id: Uuid,
    recipient: String,
    subject: String,
    state: String,
    date: String,
    created_ms: i64,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            i64::try_from(elapsed.as_millis()).unwrap_or(i64::MAX)
        })
}

/// TS `sentRow`.
fn sent_row(sent: Sent) -> MailRow {
    let mut state = Delivery::from_db(&sent.state);
    if state == Delivery::Submitting && now_ms() - sent.created_ms > SUBMIT_STALE_MS {
        state = Delivery::Unknown;
    }
    MailRow {
        id: sent.id.to_string(),
        address: sent.recipient,
        subject: sent.subject,
        date: sent.date,
        unread: None,
        state: Some(state),
    }
}

/// TS `listMail(ctx, box, page)`.
pub(super) async fn list(
    pool: &PgPool,
    config: &Config,
    actor: &Actor,
    query: ListQuery,
) -> Result<MailPage, ApiProblem> {
    let account = account::resolve(pool, config, actor).await?;
    if query.mailbox == MailBox::Inbox {
        return imap::inbox(&account, query.page).await;
    }
    let rows = sqlx::query_file_as!(
        Sent,
        "src/mail/sql/list_sent.sql",
        actor.actor_id,
        (query.page - 1) * 25
    )
    .fetch_all(pool)
    .await
    .map_err(|error| db_error(&error))?;
    let has_next = rows.len() > 25;
    Ok(MailPage {
        address: account.address,
        rows: rows.into_iter().take(25).map(sent_row).collect(),
        has_next,
    })
}

/// TS `readMail(ctx, box, id)`. 계정 확인(403/503)이 id 형식 검사(422)보다 먼저다.
pub(super) async fn read(
    pool: &PgPool,
    config: &Config,
    actor: &Actor,
    request: OpenRequest,
) -> Result<MailDetail, ApiProblem> {
    let account = account::resolve(pool, config, actor).await?;
    if request.mailbox != Some(MailBox::Sent) {
        return imap::open(&account, &request.id).await;
    }
    if !is_uuid(&request.id) {
        return Err(validation_problem([(
            Vec::new(),
            "Invalid UUID".to_owned(),
        )]));
    }
    let row = sqlx::query_file!("src/mail/sql/read_sent.sql", request.id, actor.actor_id)
        .fetch_optional(pool)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| ApiProblem::not_found("메일을 찾을 수 없습니다."))?;
    Ok(MailDetail {
        row: sent_row(Sent {
            id: row.id,
            recipient: row.recipient,
            subject: row.subject,
            state: row.state,
            date: row.date,
            created_ms: row.created_ms,
        }),
        body: row.body,
        reply_address: None,
        message_id: None,
    })
}

/// 예약 결과: 이미 있던 요청이면 그 행, 새 요청이면 SMTP로 보낼 행.
enum Reserved {
    Previous(Sent),
    Fresh(Sent),
}

/// TS `sendMail(ctx, input)`. 순서:
/// 1. `mailCompose.parse`(422), 2. `mailAccount`(403/503),
/// 3. 한 트랜잭션에서 actor 잠금, `app_users` FOR SHARE 재조회(403), `mail.use` 재확인(403),
///    같은 요청 ID의 행이 있으면 내용 비교(409) 뒤 그 행, 없으면 `submitting` 예약,
/// 4. 새 예약만 SMTP로 보내고 결과 상태와 `mail.send` 감사를 한 트랜잭션에 쓴다.
///
/// 3단계 실패는 TS처럼 감사를 남기지 않는다. 4단계는 클라이언트가 끊겨도 끝까지 한다(Node 요청 처리와 같다).
pub(super) async fn send(
    pool: &PgPool,
    config: &Config,
    actor: &Actor,
    input: &Value,
) -> Result<MailRow, ApiProblem> {
    let data = Compose::parse(input)?;
    let account = account::resolve(pool, config, actor).await?;
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let reserved = match reserve(&mut tx, actor, &account, &data).await {
        Ok(reserved) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            reserved
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            return Err(problem);
        }
    };
    let record = match reserved {
        Reserved::Previous(previous) => return Ok(sent_row(previous)),
        Reserved::Fresh(record) => record,
    };
    // SMTP 접수는 DB 트랜잭션과 묶을 수 없다. 예약한 시도는 두 번 보내지 않는다.
    let pool = pool.clone();
    let actor = actor.clone();
    layers::spawn_in_request(async move {
        let state = smtp::send(&account, record.id, &data).await;
        finish(&pool, &actor, record.id, state).await
    })
    .await
    .map_err(|error| {
        tracing::error!(%error, "mail delivery task failed");
        ApiProblem::internal()
    })?
}

async fn reserve(
    tx: &mut Tx,
    actor: &Actor,
    account: &MailAccount,
    data: &Compose,
) -> Result<Reserved, ApiProblem> {
    // approvalActor(tx, ctx, true): actor 잠금(소문자 하이픈 uuid 문자열)과 FOR SHARE 재조회.
    lock::xact_text(tx, &actor.actor_id.to_string()).await?;
    let current = write::reload(tx, actor, RowLock::Share, policy)
        .await?
        .filter(|current| current.authz_version == actor.authz_version)
        .ok_or_else(|| ApiProblem::forbidden("현재 업무 권한을 확인하세요."))?;
    write::require_grant(actor, &current, Permission::MailUse)?;
    let previous = sqlx::query_file!(
        "src/mail/sql/find_sent.sql",
        current.actor_id,
        data.request_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if let Some(previous) = previous {
        if previous.recipient != data.recipient
            || previous.subject != data.subject
            || previous.body != data.body
            || previous.in_reply_to != data.in_reply_to
        {
            return Err(ApiProblem::conflict(
                "같은 요청 ID의 메일 내용이 다릅니다.",
                "IDEMPOTENCY_KEY_REUSED",
            ));
        }
        return Ok(Reserved::Previous(Sent {
            id: previous.id,
            recipient: previous.recipient,
            subject: previous.subject,
            state: previous.state,
            date: previous.date,
            created_ms: previous.created_ms,
        }));
    }
    let record = sqlx::query_file_as!(
        Sent,
        "src/mail/sql/insert_sent.sql",
        current.actor_id,
        data.request_id,
        account.address,
        data.recipient,
        data.subject,
        data.body,
        data.in_reply_to
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(Reserved::Fresh(record))
}

/// service.ts:155-178: 상태를 바꾸고 `mail.send` 감사(SUCCESS/FAILED/UNKNOWN)를 같은 트랜잭션에 쓴다.
async fn finish(
    pool: &PgPool,
    actor: &Actor,
    id: Uuid,
    state: Delivery,
) -> Result<MailRow, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let record = sqlx::query_file_as!(Sent, "src/mail/sql/set_state.sql", id, state.as_str())
        .fetch_one(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let outcome = match state {
        Delivery::Accepted => AuditOutcome::Success,
        Delivery::Failed => AuditOutcome::Failed,
        Delivery::Submitting | Delivery::Unknown => AuditOutcome::Unknown,
    };
    let mut event = AuditEvent::new(actor, "mail.send", outcome);
    event.subject_ids = vec![record.id.to_string()];
    event.changed_fields = vec!["state".to_owned()];
    audit::write(&mut tx, event).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(sent_row(record))
}

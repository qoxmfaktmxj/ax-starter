use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{self, Tx, db_error},
    write,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;

use crate::{
    accounts,
    dto::{
        FinanceAccountSave, FinanceClosePeriod, FinanceJournalPost, FinanceJournalSave,
        FinanceReviewPeriod, hash_input,
    },
    journal,
    ledger_command::{LedgerCommand, LedgerOp},
    periods,
};

pub fn authorize(actor: &Actor, current: &Actor) -> Result<(), ApiProblem> {
    write::require_grant(actor, current, Permission::FinanceManage)?;
    if actor.data_scope != DataScope::All || current.data_scope != DataScope::All {
        return Err(ApiProblem::forbidden("전체 장부 조회 권한이 필요합니다."));
    }
    Ok(())
}

pub(crate) async fn read(
    pool: &PgPool,
    session: &Actor,
    repeatable: bool,
) -> Result<(Tx, Actor), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    if repeatable {
        sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            .execute(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
    }
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    authorize(session, &current)?;
    Ok((tx, current))
}

#[derive(Clone, Copy)]
pub(crate) enum Operation {
    Account,
    Save,
    Post,
    Review,
    Close,
    Ledger(LedgerOp),
}

#[derive(Serialize)]
#[serde(untagged)]
enum Command {
    Account(FinanceAccountSave),
    Save(FinanceJournalSave),
    Post(FinanceJournalPost),
    Review(FinanceReviewPeriod),
    Close(FinanceClosePeriod),
    Ledger(LedgerCommand),
}

impl Operation {
    fn name(self) -> &'static str {
        match self {
            Self::Account => "finance.account.save",
            Self::Save => "finance.journal.save",
            Self::Post => "finance.journal.post",
            Self::Review => "finance.period.review",
            Self::Close => "finance.period.close",
            Self::Ledger(op) => op.name(),
        }
    }

    fn parse(self, body: &Value) -> Result<Command, ApiProblem> {
        match self {
            Self::Account => FinanceAccountSave::parse(body).map(Command::Account),
            Self::Save => FinanceJournalSave::parse(body).map(Command::Save),
            Self::Post => FinanceJournalPost::parse(body).map(Command::Post),
            Self::Review => FinanceReviewPeriod::parse(body).map(Command::Review),
            Self::Close => FinanceClosePeriod::parse(body).map(Command::Close),
            Self::Ledger(op) => op.parse(body).map(Command::Ledger),
        }
    }
}

impl Command {
    fn audit(&self) -> (&str, &'static [&'static str]) {
        match self {
            Self::Account(c) => (&c.request_id, &["code", "name", "type", "active", "isBank"]),
            Self::Save(c) => (&c.request_id, &["postingDate", "description", "lines"]),
            Self::Post(c) => (&c.request_id, &["status", "ledger"]),
            Self::Review(c) => (
                &c.request_id,
                &["month", "evidence", "reviewedBy", "reviewedAt"],
            ),
            Self::Close(c) => (&c.review.request_id, &["closedBy", "closedAt"]),
            Self::Ledger(c) => c.audit(),
        }
    }
}

pub(crate) async fn change(
    pool: &PgPool,
    session: &Actor,
    op: Operation,
    body: &Value,
) -> Result<Value, ApiProblem> {
    let name = op.name();
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        name,
        &[],
        |tx, actor| async move {
            // 원본은 재인가 다음에 검증하므로 유효성 실패도 실패 감사에 포함한다.
            let cmd = match authorize(session, &actor).and_then(|_| op.parse(body)) {
                Ok(cmd) => cmd,
                Err(e) => return (tx, Err(e)),
            };
            let input = hash_input(&cmd);
            let (request_id, fields) = cmd.audit();
            let actor_id = actor.actor_id;
            let command = &cmd;
            command::run(
                tx,
                &actor,
                name,
                request_id,
                &input,
                fields,
                |mut tx| async move {
                    let result = match command {
                        Command::Account(c) => accounts::save(&mut tx, c).await,
                        Command::Save(c) => journal::save(&mut tx, c).await,
                        Command::Post(c) => journal::post(&mut tx, c).await,
                        Command::Review(c) => periods::review(&mut tx, actor_id, c).await,
                        Command::Close(c) => periods::close(&mut tx, actor_id, c).await,
                        Command::Ledger(c) => c.execute(&mut tx, actor_id).await,
                    };
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;

    #[test]
    fn hash_inputs_match_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../kernel/tests/fixtures/command-vectors/finance.json"
        ))
        .unwrap();
        for (op, count) in [
            (Operation::Account, 4),
            (Operation::Save, 4),
            (Operation::Post, 1),
            (Operation::Review, 1),
            (Operation::Close, 1),
        ] {
            let group = fixture["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["operation"] == op.name())
                .unwrap();
            let cases = group["cases"].as_array().unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let cmd = op.parse(&case["body"]).unwrap();
                let input = hash_input(&cmd);
                assert_eq!(input["requestId"], cmd.audit().0);
                assert_eq!(
                    command::stringify(&input),
                    case["serialized"],
                    "{}",
                    op.name()
                );
                assert_eq!(command::digest(&input), case["sha256"], "{}", op.name());
            }
        }
    }

    #[test]
    fn save_requires_a_complete_revision_and_reports_nested_errors() {
        let invalid = FinanceJournalSave::parse(&json!({
            "requestId":"a0000000-0000-4000-8000-000000000065","postingDate":"0000-01-01","description":"test",
            "lines":[{"accountId":"invalid","credit":"01","debit":"0"},null],"id":null
        }))
        .unwrap_err();
        let issues = invalid.issues.unwrap();
        assert_eq!(issues[0]["message"], "유효한 연도를 입력하세요.");
        assert_eq!(issues[1]["path"], json!(["lines", 0, "accountId"]));
        assert_eq!(issues[2]["path"], json!(["lines", 0, "credit"]));
        assert_eq!(issues[3]["path"], json!(["lines", 1]));
        assert_eq!(issues[4], json!({"path":[],"message":"Invalid input"}));
    }
}

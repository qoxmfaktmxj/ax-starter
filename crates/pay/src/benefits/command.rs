//! benefit_commands는 명령 종류와 계정 전체에서 요청 번호를 공유한다.
use super::{conflict, dto::*};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    command::digest,
    db::{Tx, db_error},
    validate::parse_id,
};
use serde_json::{Value, json};
use std::future::Future;
use uuid::Uuid;

pub(super) struct Command {
    action: &'static str,
    request_id: String,
    input: Value,
    result_id: String,
}

impl BenefitPolicyCommand {
    pub(super) fn command(&self) -> Command {
        Command {
            action: "benefits.policy.save",
            request_id: self.request_id.clone(),
            input: json!([self.id.as_deref().unwrap_or(""), self]),
            result_id: self
                .id
                .clone()
                .unwrap_or_else(|| Uuid::new_v4().to_string()),
        }
    }
}

impl BenefitRequestCommand {
    pub(super) fn command(&self) -> Command {
        Command {
            action: "benefits.request.submit",
            request_id: self.request_id.clone(),
            input: json!([self.policy_id, self]),
            result_id: Uuid::new_v4().to_string(),
        }
    }
}

impl BenefitDecisionCommand {
    pub(super) fn command(&self, id: &str) -> Command {
        Command {
            action: "benefits.request.decide",
            request_id: self.request_id.clone(),
            input: json!([id, self]),
            result_id: id.to_owned(),
        }
    }
}

impl BenefitWithdrawCommand {
    pub(super) fn command(&self, id: &str) -> Command {
        Command {
            action: "benefits.request.withdraw",
            request_id: self.request_id.clone(),
            input: json!([id, self]),
            result_id: id.to_owned(),
        }
    }
}

impl Command {
    pub(super) async fn perform<F, Fut>(
        self,
        mut tx: Tx,
        session: &Actor,
        run: F,
    ) -> Result<BenefitResult, ApiProblem>
    where
        F: FnOnce(Tx, Uuid) -> Fut,
        Fut: Future<Output = Result<(Tx, Vec<&'static str>), ApiProblem>> + Send,
    {
        let request_id = parse_id(&self.request_id)?;
        let result_id = parse_id(&self.result_id)?;
        let signature = digest(&self.input);
        let created = sqlx::query!(
            "INSERT INTO benefit_commands(request_id,actor_id,action,signature,result_id)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
            request_id,
            session.actor_id,
            self.action,
            signature,
            result_id
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        if created.rows_affected() == 0 {
            let saved = sqlx::query!("SELECT actor_id,action,signature,result_id FROM benefit_commands WHERE request_id=$1", request_id)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|e| db_error(&e))?
                .filter(|row| row.actor_id == session.actor_id && row.action == self.action && row.signature == signature)
                .ok_or_else(|| conflict("이미 사용한 요청 번호입니다."))?;
            tx.commit().await.map_err(|e| db_error(&e))?;
            return Ok(BenefitResult {
                id: saved.result_id.to_string(),
            });
        }
        let (mut tx, fields) = run(tx, result_id).await?;
        let mut event = AuditEvent::new(session, self.action, AuditOutcome::Success);
        event.subject_ids = vec![self.result_id.clone()];
        event.changed_fields = fields.into_iter().map(str::to_owned).collect();
        audit::write(&mut tx, event).await?;
        tx.commit().await.map_err(|e| db_error(&e))?;
        Ok(BenefitResult { id: self.result_id })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use ax_kernel::command::stringify;

    #[test]
    fn signatures_match_ts_call_sites() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/benefits.json"
        ))
        .unwrap();
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 4);
        let mut total = 0;
        for op in operations {
            let action = op["operation"].as_str().unwrap();
            for case in op["cases"].as_array().unwrap() {
                let body = &case["body"];
                let id = || case["ctx"]["id"].as_str().unwrap();
                let cmd = match action {
                    "benefits.policy.save" => BenefitPolicyCommand::parse(body).unwrap().command(),
                    "benefits.request.submit" => {
                        BenefitRequestCommand::parse(body).unwrap().command()
                    }
                    "benefits.request.decide" => {
                        BenefitDecisionCommand::parse(body).unwrap().command(id())
                    }
                    "benefits.request.withdraw" => {
                        BenefitWithdrawCommand::parse(body).unwrap().command(id())
                    }
                    _ => panic!("알 수 없는 명령 {action}"),
                };
                assert_eq!(cmd.action, action);
                assert_eq!(
                    stringify(&cmd.input),
                    case["serialized"],
                    "{}",
                    case["name"]
                );
                assert_eq!(digest(&cmd.input), case["sha256"], "{}", case["name"]);
                total += 1;
            }
        }
        assert_eq!(total, 11);
    }
}

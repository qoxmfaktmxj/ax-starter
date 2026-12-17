//! 복리후생 정책, 신청과 심사. TS packages/server/benefits/service.ts.
mod command;
mod dto;
mod read;
mod routes;
mod service;

pub use dto::{
    BenefitDecisionCommand, BenefitPolicyCommand, BenefitRequestCommand, BenefitWithdrawCommand,
};
pub use routes::router;

use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    db::{Tx, db_error},
    write::{self, RowLock},
};
use uuid::Uuid;

fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("복리후생 업무 권한을 확인하세요.")
}
fn not_found() -> ApiProblem {
    ApiProblem::not_found("복리후생 기준 또는 신청을 찾을 수 없습니다.")
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "CONFLICT")
}

struct Identity {
    employee_id: Option<Uuid>,
    linked_employee_id: Option<Uuid>,
    org_id: Option<Uuid>,
    can_apply: bool,
    can_manage: bool,
    global: bool,
}

#[derive(Clone, Copy)]
enum Operation {
    Read,
    Write,
    Decide,
}

async fn identity(
    tx: &mut Tx,
    session: &Actor,
    operation: Operation,
) -> Result<Identity, ApiProblem> {
    let lock = match operation {
        Operation::Read => RowLock::Unlocked,
        Operation::Write | Operation::Decide => RowLock::Share,
    };
    let actor = write::reload(tx, session, lock, policy)
        .await?
        .filter(|a| a.authz_version == session.authz_version)
        .ok_or_else(forbidden)?;
    let has_self = write::has(session, &actor, Permission::BenefitsSelf);
    let has_manage = write::has(session, &actor, Permission::BenefitsManage);
    let global = has_manage && actor.data_scope == DataScope::All;
    // 심사는 신청자와 심사자를 ID 순으로 한 번에 잠근다.
    let status = if let (Some(id), Some(org)) = (actor.employee_id, actor.org_id) {
        match operation {
            Operation::Write => {
                sqlx::query_scalar!("SELECT status FROM employees WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL FOR SHARE", id, org)
                    .fetch_optional(&mut **tx)
                    .await
            }
            Operation::Read | Operation::Decide => {
                sqlx::query_scalar!("SELECT status FROM employees WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL", id, org)
                    .fetch_optional(&mut **tx)
                    .await
            }
        }
        .map_err(|e| db_error(&e))?
    } else {
        None
    };
    let active = status.as_deref() == Some("ACTIVE");
    let can_manage = global || (has_manage && actor.data_scope == DataScope::Org && active);
    // 계정의 조직이 아직 갱신되지 않아도 연결 사원의 자기 심사를 막는다.
    let linked_employee_id = actor.employee_id;
    let employee_id = linked_employee_id.filter(|_| has_self && status.is_some());
    if employee_id.is_none() && !can_manage {
        return Err(forbidden());
    }
    Ok(Identity {
        employee_id,
        linked_employee_id,
        org_id: actor.org_id.filter(|_| status.is_some()),
        can_apply: has_self && active,
        can_manage,
        global,
    })
}

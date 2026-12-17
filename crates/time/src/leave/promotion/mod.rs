//! 사용촉진 통지, 사용 계획과 만료 근거.
mod dto;
mod read;
mod routes;
mod service;

pub use dto::{LeaveExpiryBasisList, LeavePromotionWorkspace};
pub use read::{expiry, read};
pub(crate) use routes::router;
pub use service::change;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    write,
};

fn denied() -> ApiProblem {
    ApiProblem::forbidden("연차 사용촉진을 조회하거나 처리할 권한을 확인하세요.")
}

struct Access {
    manage: bool,
    can_self: bool,
    all: bool,
}

fn rights(session: &Actor, actor: &Actor) -> Result<Access, ApiProblem> {
    if session.data_scope != actor.data_scope {
        return Err(denied());
    }
    let all = actor.data_scope == DataScope::All;
    let manage = write::has(session, actor, Permission::LeaveManage)
        && (all || (actor.data_scope == DataScope::Org && actor.org_id.is_some()));
    let can_self = write::has(session, actor, Permission::LeaveSelf)
        && actor.employee_id.is_some()
        && actor.org_id.is_some();
    if !manage && !can_self {
        return Err(denied());
    }
    Ok(Access {
        manage,
        can_self,
        all,
    })
}

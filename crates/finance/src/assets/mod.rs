//! 고정자산 분류, 취득, 감가상각과 처분.
mod dto;
mod read;
mod routes;
mod service;

pub(crate) use routes::router;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    write,
};

fn authorize(session: &Actor, current: &Actor) -> Result<(), ApiProblem> {
    write::require_grant(session, current, Permission::AssetsManage)?;
    if session.data_scope != DataScope::All || current.data_scope != DataScope::All {
        return Err(ApiProblem::forbidden(
            "전사 고정자산 관리 권한이 필요합니다.",
        ));
    }
    Ok(())
}

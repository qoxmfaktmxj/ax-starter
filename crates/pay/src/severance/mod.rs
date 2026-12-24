//! 퇴직금 초안, 원천 재검증과 지급 확정.
mod dto;
mod read;
mod routes;
mod service;
mod settlement;
pub(crate) use routes::router;

use ax_kernel::{ApiProblem, time::timestamp};

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "SEVERANCE_CONFLICT")
}
fn stale() -> ApiProblem {
    conflict("퇴직금 초안이 변경되었습니다. 다시 조회하세요.")
}

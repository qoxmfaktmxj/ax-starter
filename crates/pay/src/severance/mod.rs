//! 퇴직금 초안, 원천 재검증과 지급 확정.
mod dto;
mod read;
mod routes;
mod service;
mod settlement;
pub(crate) use routes::router;

use ax_kernel::{ApiProblem, time::js_iso_string};
use ax_rules::attendance::unix_ms;
use time::OffsetDateTime;

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "SEVERANCE_CONFLICT")
}
fn stale() -> ApiProblem {
    conflict("퇴직금 초안이 변경되었습니다. 다시 조회하세요.")
}
fn timestamp(at: OffsetDateTime) -> Result<String, ApiProblem> {
    js_iso_string(unix_ms(at)).ok_or_else(ApiProblem::internal)
}

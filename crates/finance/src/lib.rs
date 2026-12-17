//! 총계정원장, 전표 전기, 회계기간과 재무제표.
pub mod accounts;
mod authorize;
mod dto;
pub mod journal;
mod payroll;
pub mod periods;
pub mod posting;
mod reports;
mod routes;
pub mod statements;

pub use authorize::authorize;
pub use routes::router;

use ax_kernel::ApiProblem;

const PAGE_SIZE: i64 = 50;

// 원장 행은 numeric(16,0)이며 합계도 정수로 유지한다.
fn won(text: &str) -> Result<i128, ApiProblem> {
    text.parse().map_err(|_| ApiProblem::internal())
}

//! 급여 공통 권한과 원 단위 계산.
pub mod access;
pub mod calculation;
mod insurance_estimate;
pub mod pay_schedule;
pub(crate) mod profile;
mod routes;
pub mod withholding;

pub(crate) use routes::router;

//! 급여 공통 권한과 원 단위 계산.
pub mod access;
mod amounts;
mod calculate;
pub mod calculation;
mod dto;
mod input;
mod insurance;
mod read;
mod regime_basis;
mod register;
mod run_routes;
pub mod salary_basis;
mod service;
mod tax;
mod write;

pub use amounts::calculate_amounts;
pub use dto::{PayrollBenefit, PayrollFigures, PayrollItem, PayrollLine};
pub use input::{PayrollAmount, SalaryProration};
pub use register::{RegisterOrg, register_org};
mod insurance_estimate;
pub mod pay_schedule;
pub mod payout;
pub(crate) mod profile;
mod routes;
pub mod withholding;

pub(crate) use routes::router;

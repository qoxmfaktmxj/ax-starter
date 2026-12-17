//! 급여 기준 이력. TS `packages/server/payroll-profiles/`.

pub mod basis;
mod dto;
mod routes;
mod service;

pub use dto::{PayrollProfileCommand, PayrollProfileQuery};
pub(crate) use routes::router;

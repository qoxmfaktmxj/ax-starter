//! 근로시간제 배정과 기간 정산.

mod dto;
mod facts;
pub mod plans;
mod routes;
mod service;

pub(crate) use routes::router;

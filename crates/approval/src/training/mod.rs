//! 교육 과정, 회차와 필수 교육 배정/이수.
mod dto;
pub mod enrollment;
mod requirements;
mod routes;
mod service;

pub(crate) use routes::router;

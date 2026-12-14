//! AX 백엔드 공통 커널: 설정, 오류, DB, 시간, HTTP 계층과 공용 규칙.

pub mod actor;
pub mod config;
pub mod db;
pub mod error;
pub mod http;
pub mod layers;
pub mod money;
pub mod rules;
pub mod time;
pub mod validate;

pub use config::Config;
pub use error::ApiProblem;

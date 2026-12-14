//! AX 백엔드 공통 커널: 설정, 오류, DB, 시간, HTTP 계층과 공용 규칙.

pub mod actor;
pub mod audit;
pub mod command;
pub mod config;
pub mod db;
pub mod error;
pub mod http;
pub mod layers;
pub mod lock;
pub mod money;
pub mod rules;
pub mod time;
pub mod validate;
pub mod version;
pub mod write;

pub use config::Config;
pub use error::ApiProblem;

//! 과세 프로필과 지급일 기준 조회.
mod dto;
mod routes;
mod service;

pub use dto::TaxProfileSummary;
pub(crate) use routes::router;
pub use service::{TaxProfile, tax_profile_at, tax_profile_summary};

pub const TAX_PROFILE_SCOPE_ISSUE: &str =
    "다른 조직에서 등록한 과세 프로필입니다. 현재 조직에서 과세 프로필을 다시 등록하세요.";

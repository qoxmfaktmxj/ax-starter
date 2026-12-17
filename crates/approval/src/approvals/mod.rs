//! 결재함. TS `packages/server/approvals/service.ts`, `packages/contracts/approvals.ts`.

mod create;
mod detail;
mod list;
mod read;
pub(crate) mod routes;
mod transition;

pub use create::{ApprovalResult, NewApprovalHeader, create_approval};
pub use list::{ApprovalBox, ApprovalPage, ApprovalPageSize, ApprovalSummary, list};

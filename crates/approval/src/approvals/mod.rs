//! 결재함. TS `packages/server/approvals/service.ts`, `packages/contracts/approvals.ts`.

mod list;

pub use list::{ApprovalBox, ApprovalPage, ApprovalPageSize, ApprovalSummary, list};

//! 교육 신청. TS `packages/server/education-requests/service.ts`, `packages/contracts/education-requests.ts`.

mod dto;
mod latest;
mod routes;
mod service;
mod snapshot;
mod submit;

pub use dto::EducationSubmitCommand as SubmitCommand;
pub use latest::{EducationCourse, EducationDraftSummary, latest_draft};
pub(crate) use routes::router;
pub use snapshot::{EducationSnapshot, assert_open_draft, education_snapshot};

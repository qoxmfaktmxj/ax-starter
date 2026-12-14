//! 교육 신청. TS `packages/server/education-requests/service.ts`, `packages/contracts/education-requests.ts`.

mod latest;

pub use latest::{EducationCourse, EducationDraftSummary, latest_draft};

//! 채용과 입사. TS `packages/server/recruiting/{service,tables}.ts`, `packages/contracts/recruiting.ts`,
//! `apps/web/app/api/recruiting/route.ts`.

mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::{
    OPERATION, RecruitmentCandidate, RecruitmentCommand, RecruitmentOrganization,
    RecruitmentOverview, RecruitmentPosting, RecruitmentQuery, change, read,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::read, routes::change))
}

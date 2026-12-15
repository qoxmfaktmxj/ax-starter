//! 성과 평가. TS `packages/server/performance/{service,tables}.ts`, `packages/contracts/performance.ts`,
//! `apps/web/app/api/performance/route.ts`(`workspaceRoute`).

mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::{
    PerformanceCommand, PerformanceCriterion, PerformanceCycle, PerformanceOrganization,
    PerformanceReview, PerformanceWorkspace, change, read,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::read, routes::change))
}

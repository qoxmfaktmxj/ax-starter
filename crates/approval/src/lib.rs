//! 교육 과정, 필수 교육 및 결재 업무.

pub mod approvals;
pub mod education;
pub mod training;

use ax_auth::policy::permissions_for_role as policy;
use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use std::sync::Arc;
use utoipa_axum::router::OpenApiRouter;

pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    training::router()
}

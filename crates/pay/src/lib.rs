//! 급여 기준과 복리후생 업무.

pub mod adapters;
pub mod benefits;
pub mod payroll;
pub mod payroll_profiles;
pub mod retirement;
pub mod severance;
pub mod tax_profiles;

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
    benefits::router()
        .merge(payroll_profiles::router())
        .merge(tax_profiles::router())
        .merge(payroll::router())
        .merge(retirement::router())
        .merge(severance::router())
}

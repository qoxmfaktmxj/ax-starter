//! 인사기록카드. TS `packages/server/personnel/{service,tables}.ts`, `packages/contracts/personnel.ts`,
//! `apps/web/app/api/personnel/route.ts`.

mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::{
    OPERATION, PersonnelCommand, PersonnelDetails, PersonnelEmployee, PersonnelOverview,
    PersonnelQuery, PersonnelRecord, change, read,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::read, routes::change))
}

//! 조직 개요와 조직 화면 변경. TS `packages/server/organization/service.ts`,
//! `packages/contracts/organization.ts`, `apps/web/app/api/organization/route.ts`.

mod read;
mod routes;
mod update;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use read::{
    CorporationRef, DirectoryAccount, DirectoryEmployee, DirectoryOrg, ManagedOrg,
    OrganizationManagement, OrganizationOverview, OrganizationSelf, OverviewView, overview,
};
pub use update::{OPERATION as UPDATE_OPERATION, OrganizationUpdate, UpdateKind, update};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::read, routes::change))
}

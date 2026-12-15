//! 인사 기준과 발령. TS `packages/server/hr-register/{service,tables}.ts`, `packages/contracts/hr-register.ts`,
//! `apps/web/app/api/hr-register/route.ts`.

mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::{
    HrAppointment, HrAssignment, HrBasis, HrEmployee, HrOrganization, HrRegister,
    HrRegisterCommand, HrRegisterQuery, OPERATION, read, save,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::read, routes::save))
}

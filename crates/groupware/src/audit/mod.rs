//! 감사 조회. TS `apps/web/app/api/audit/route.ts`, `packages/server/audit/service.ts`.

pub(crate) mod js_date;
mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::list))
}

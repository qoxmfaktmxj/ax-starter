//! 프로젝트. TS `apps/web/app/api/projects/route.ts`, `packages/server/projects/{service,tables}.ts`,
//! `packages/contracts/projects.ts`.

mod dto;
mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::{extract::FromRef, routing::get};
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().route(
        "/api/projects",
        get(routes::workspace).post(routes::command),
    )
}

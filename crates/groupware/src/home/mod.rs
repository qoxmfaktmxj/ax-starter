//! 홈과 내 정보. TS `apps/web/app/api/{home,home/system,home/mode,my-profile,my-profile/view}/route.ts`,
//! `packages/server/home/{service,workspace}.ts`, `packages/server/organization/my-profile.ts`.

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
    OpenApiRouter::new()
        .routes(routes!(routes::workspace))
        .routes(routes!(routes::system_workspace))
        .routes(routes!(routes::mode, routes::update_mode))
        .routes(routes!(routes::my_profile))
        .routes(routes!(routes::my_profile_view))
}

//! 메일. TS `packages/server/mail/{service.ts,account.ts,imap.ts}`, `apps/web/app/api/mail/route.ts`,
//! `apps/web/app/api/mail/open/route.ts`.

mod account;
mod dto;
mod imap;
mod routes;
mod service;
mod smtp;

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
        .routes(routes!(routes::list, routes::send))
        .routes(routes!(routes::open))
}

//! 채팅. TS `packages/server/chat/service.ts`, `apps/web/app/api/chat/route.ts`,
//! `apps/worker/chat-gateway.ts`(실시간 WebSocket `GET /api/chat/live`).

mod dto;
mod listener;
mod live;
mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use dto::{RoomSummary, Signal};
pub use live::Hub;
pub use service::{Account, change, delivery, identity, mark_read, prune_expired};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(routes::query, routes::change, routes::mark_read))
}

/// 실시간 WebSocket 경로. 상태는 ax-server가 시작할 때 만든 [`Hub`]다.
pub fn live_router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    Arc<Hub>: FromRef<S>,
{
    OpenApiRouter::new().routes(routes!(live::live))
}

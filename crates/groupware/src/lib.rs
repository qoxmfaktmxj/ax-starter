//! 그룹웨어 업무 API. 첫 모듈은 화면이 공통으로 부르는 조회(`/api/me` 등)다.

mod audit;
pub mod chat;
mod download;
mod exports;
pub mod files;
mod home;
mod mail;
mod me;
pub mod storage;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

/// 그룹웨어 경로 중 공통 계층(`layers::standard`)을 쓰는 것. 상태는 ax-server의 AppState에서 `FromRef`로 받는다.
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    me::router()
        .merge(audit::router())
        .merge(home::router())
        .merge(files::router())
        .merge(exports::router())
        .merge(mail::router())
        .merge(chat::router())
}

/// 업로드 경로. 업로드 계층(`layers::upload`)을 이미 씌웠으므로 `layers::standard` 밖에서 합친다.
pub fn upload_router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    files::upload_router()
}

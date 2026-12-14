//! 그룹웨어 업무 API. 첫 모듈은 화면이 공통으로 부르는 조회(`/api/me` 등)다.

mod audit;
mod home;
mod me;
mod storage;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

/// 그룹웨어 경로 전체. 상태는 ax-server의 AppState에서 `FromRef`로 받는다.
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    me::router().merge(audit::router()).merge(home::router())
}

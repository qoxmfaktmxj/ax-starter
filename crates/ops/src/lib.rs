//! 운영 업무 API(spec D1 ax-ops). 첫 모듈은 프로젝트(`/api/projects`)다.

mod maintenance;
pub mod manufacturing;
mod mes;
mod projects;
mod scope;
mod subcontract;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

/// 운영 경로 전체. 상태는 ax-server의 AppState에서 `FromRef`로 받는다.
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    projects::router()
        .merge(maintenance::router())
        .merge(manufacturing::router())
        .merge(mes::router())
        .merge(subcontract::router())
}

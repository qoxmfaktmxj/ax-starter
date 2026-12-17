//! 근태와 휴가. 타각, 팀 근태, 달력, 일별 근무, 근로시간제와 휴가 신청을 처리한다.

pub mod attendance;
pub mod calendar;
pub mod leave;
pub mod regime;
pub mod schedule;
mod validation;
mod work;

use std::{collections::BTreeSet, sync::Arc};

use ax_kernel::{Config, actor::Permission};
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

/// 쓰기와 재조회가 쓰는 현재 역할 정책.
pub(crate) fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

/// 근태 경로 전체. 상태는 ax-server의 AppState에서 `FromRef`로 받는다.
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    attendance::router()
        .merge(calendar::router())
        .merge(work::router())
        .merge(regime::router())
        .merge(leave::router())
}

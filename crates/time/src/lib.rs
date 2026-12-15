//! 근태와 휴가(spec D1 ax-time). 타각과 팀 근태(`/api/attendance`, `/api/attendance/team`), 조직 근무 달력과
//! 국가 공휴일 반영(`/api/attendance/calendar`, `/api/attendance/calendar/national-holidays`)이 Task 5.1이다.
//! 근무표 조회(`schedule`), 근로시간제 근무표(`regime`), 휴가 구간 계산과 승인 휴가 반영(`leave`)은
//! 근무 정정(Task 5.2)과 근로시간제(Task 5.3)가 함께 쓰는 기반 함수다.

pub mod attendance;
pub mod calendar;
pub mod leave;
pub mod regime;
pub mod schedule;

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
    attendance::router().merge(calendar::router())
}

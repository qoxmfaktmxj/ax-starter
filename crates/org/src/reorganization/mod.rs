//! 조직도와 조직개편안. TS `packages/server/org-master/{reorganization,reorganization-tables}.ts`,
//! `packages/contracts/reorganization.ts`, `apps/web/app/api/org-master/{chart,reorganizations}/route.ts`.
//! 상태 계산(검증, 적용, 되돌리기, 겹침, 조직도, 비교 행)은 `ax_rules::reorganization`
//! (TS `packages/core/reorganization.ts`)에 있다.

mod apply;
mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::{ApiProblem, Config, db::Tx, lock};
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use apply::apply_due;
pub use service::{
    ChartMember, Detail, Directory, OrgChart, PlanStatus, Reason, ReorganizationCommand, Summary,
    change, chart, directory,
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::chart))
        .routes(routes!(routes::plans, routes::change))
}

/// TS `lockHierarchy`(reorganization.ts:89-92). 부서 저장(`org_master`)과 같은 키라 개편안 변경, 효력일 적용,
/// 부서 저장이 한 계층에서 차례로 검증한다.
async fn lock_hierarchy(tx: &mut Tx) -> Result<(), ApiProblem> {
    lock::xact_text(tx, "org.master.hierarchy").await
}

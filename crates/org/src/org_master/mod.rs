//! 전사 조직 기준(부서 계층)과 법인. TS `packages/server/org-master/{service,corporations}.ts`,
//! `packages/contracts/{org-master,corporations}.ts`, `apps/web/app/api/org-master/{,corporations/}route.ts`.
//! 조직도(`chart`)와 조직개편(`reorganizations`)은 `crate::reorganization`(Task 4.2)에 있다.

mod corporations;
mod routes;
mod service;

use std::{collections::BTreeSet, sync::Arc};

use ax_kernel::{Config, actor::Permission};
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::require_org_master;
// 조직개편(`crate::reorganization`)이 같은 조회 조건, 업무 날짜, Zod 필드 빌더를 쓴다.
pub(crate) use corporations::{iso, parse_query, today};
pub(crate) use service::{code, nullable_uuid, nullable_version};

/// 쓰기와 재조회가 쓰는 현재 역할 정책.
pub(crate) fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::departments, routes::save_department))
        .routes(routes!(routes::corporations, routes::change_corporation))
}

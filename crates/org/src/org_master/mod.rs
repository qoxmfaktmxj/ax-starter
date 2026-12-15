//! 전사 조직 기준(부서 계층)과 법인. TS `packages/server/org-master/{service,corporations}.ts`,
//! `packages/contracts/{org-master,corporations}.ts`, `apps/web/app/api/org-master/{,corporations/}route.ts`.
//! 조직도(`chart`)와 조직개편(`reorganizations`)은 Task 4.2가 더한다.

mod corporations;
mod routes;
mod service;

use std::{collections::BTreeSet, sync::Arc};

use ax_kernel::{Config, actor::Permission};
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::require_org_master;

/// 쓰기와 재조회가 쓰는 현재 역할 정책.
fn policy(role_code: &str) -> BTreeSet<Permission> {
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

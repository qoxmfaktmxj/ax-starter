//! 조직과 인사 업무(spec D1 ax-org). 홈과 내 정보가 쓰는 조직 개요 조회(Task 3.3)와 조직 화면,
//! 전사 조직 기준, 법인 경로(`/api/organization`, `/api/org-master`, `/api/org-master/corporations`,
//! Task 4.1), 조직도와 조직개편(`/api/org-master/chart`, `/api/org-master/reorganizations`, Task 4.2)이 있다.
//! 사원 단건 조회는 첨부(Task 3.4)가 먼저 옮겼고, 사원 목록 조회와 일괄 저장(`/api/employees/*`)은 Task 4.3이다.
//! 사원 등록 기본급은 [`ports::PayrollSalaryPort`]로 부른다(구현은 ax-pay, 주입은 ax-server).
//! 인사 기준과 발령(`/api/hr-register`), 인사기록카드(`/api/personnel`)는 Task 4.4다.
//! 채용과 입사(`/api/recruiting`), 성과 평가(`/api/performance`)는 Task 4.5다.

mod common;
pub mod employees;
pub mod hr_register;
pub mod org_master;
pub mod organization;
pub mod performance;
pub mod personnel;
pub mod recruiting;
pub mod reorganization;

pub use employees::ports;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;

/// 조직 경로 전체. 상태는 ax-server의 AppState에서 `FromRef`로 받는다.
pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
    Arc<dyn ports::PayrollSalaryPort>: FromRef<S>,
{
    organization::router()
        .merge(org_master::router())
        .merge(reorganization::router())
        .merge(employees::router())
        .merge(hr_register::router())
        .merge(personnel::router())
        .merge(recruiting::router())
        .merge(performance::router())
}

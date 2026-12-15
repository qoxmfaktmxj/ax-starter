//! 사원 조회와 일괄 저장. TS `packages/server/employees/service.ts`, `packages/contracts/employees.ts`,
//! `apps/web/app/api/employees/{[id],batch,query}/route.ts`와 현재 급여 SQL 조각(`payroll-profiles/basis.ts`).
//! 단건 조회는 첨부(Task 3.4)가 먼저 옮겼고 사원관리 경로는 Task 4.3이, 출력(Phase 9)이 목록 조회를 더 쓴다.

mod batch;
pub mod ports;
mod query;
mod read;
mod routes;
mod salary_sql;

use std::sync::Arc;

use ax_kernel::Config;
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use batch::{
    BatchChange, BatchSaveRequest, BatchSaveResult, Conflict, EmployeeChanges, IdMapItem,
    NewEmployee, OPERATION as BATCH_OPERATION, RowError, VersionItem, retire, save_batch,
};
pub use query::{
    EmployeeFilters, EmployeePage, EmployeeQuery, EmployeeRowSchema, EmployeeSort, query_employees,
};
pub use read::{ScopeFilter, get_employee, path_id, read_scope, scope_filter};
pub use salary_sql::current_salary_sql;

use ports::PayrollSalaryPort;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
    Arc<dyn PayrollSalaryPort>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::detail))
        .routes(routes!(routes::save))
        .routes(routes!(routes::query))
}

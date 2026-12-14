//! 사원 단건 조회. TS `packages/server/employees/service.ts`의 읽기 부분과 현재 급여 SQL 조각
//! (`payroll-profiles/basis.ts`). 첨부(Task 3.4)가 먼저 쓰고 사원관리 경로(Task 4.3)와 출력(Phase 9)이 더 쓴다.

mod read;
mod salary_sql;

pub use read::{ScopeFilter, get_employee, read_scope, scope_filter};
pub use salary_sql::current_salary_sql;

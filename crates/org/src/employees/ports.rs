//! 조직 <-> 급여 순환을 끊는 포트(모듈 계획 0.7절). 사원 등록이 급여 기준을 만들 때 ax-pay를 직접 부르지 않고
//! 이 트레이트를 부른다. 구현은 `ax_pay::adapters::PayrollSalaryAdapter`, 주입은 ax-server 상태다.

use ax_kernel::{ApiProblem, db::Tx, money::Money};
use time::Date;
use uuid::Uuid;

/// TS `initializePayrollSalary`(payroll-profiles/basis.ts:18) 입력.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InitialSalary {
    pub employee_id: Uuid,
    pub org_id: Uuid,
    pub monthly_salary: Option<Money>,
    pub hire_date: Date,
    pub actor_id: Uuid,
}

/// 사원 등록 기본급(급여 기준 이력의 BASELINE 행).
#[async_trait::async_trait]
pub trait PayrollSalaryPort: Send + Sync {
    /// 같은 트랜잭션에서 등록 기본급을 남긴다. 급여가 없으면 아무 일도 하지 않는다.
    async fn initialize(&self, tx: &mut Tx, input: InitialSalary) -> Result<(), ApiProblem>;
}

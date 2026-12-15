//! ax-org 포트 구현. ax-server가 상태에 넣는다.

use ax_kernel::{ApiProblem, db::Tx};
use ax_org::ports::{InitialSalary, PayrollSalaryPort};

use crate::payroll_profiles::basis;

/// 사원 등록 기본급(`basis::initialize_payroll_salary`).
pub struct PayrollSalaryAdapter;

#[async_trait::async_trait]
impl PayrollSalaryPort for PayrollSalaryAdapter {
    async fn initialize(&self, tx: &mut Tx, input: InitialSalary) -> Result<(), ApiProblem> {
        basis::initialize_payroll_salary(tx, input).await
    }
}

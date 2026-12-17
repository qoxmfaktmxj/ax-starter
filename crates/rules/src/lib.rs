//! 서버 계산 규칙(spec D1 ax-rules). DB와 HTTP를 모르는 순수 함수만 둔다. TS `packages/core`의 계산을 옮긴다.

pub mod assets;
pub mod attendance;
pub mod day_work;
pub mod leave_accrual;
pub mod leave_promotion;
pub mod national_holidays;
pub mod payroll_tax;
pub mod purchasing_rfq;
pub mod reorganization;
pub mod sales;
pub mod sales_tax_invoice;
pub mod severance;
pub mod severance_tax;
pub mod social_insurance;
pub mod work_regimes;

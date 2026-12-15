//! 급여 업무(spec D1 ax-pay). 지금은 급여 기준 이력의 기본급 근거(`payroll_profiles::basis`, Task 4.3)와
//! 사원 등록 기본급 포트 구현(`adapters`)만 있다. ax-pay는 ax-org에 의존하고 반대 방향은 없다(모듈 계획 0.7절).

pub mod adapters;
pub mod payroll_profiles;

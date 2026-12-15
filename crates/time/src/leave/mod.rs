//! 휴가. 이 Task에는 근무 판정이 쓰는 휴가 구간 계산(`calculation`)과 승인 휴가 반영(`settlement`)만 있다.
//! 휴가 신청과 결재 API는 Task 5.2다.

pub mod calculation;
pub mod settlement;

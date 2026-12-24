use crate::ApiProblem;

/// 금액. DB `numeric`과 소수 그대로 주고받는다.
pub type Money = rust_decimal::Decimal;

/// 원 단위 정수 금액(`numeric(16,0)::text`). 합계도 정수로 유지한다. 정수가 아니면 500이다.
pub fn won(text: &str) -> Result<i128, ApiProblem> {
    text.parse().map_err(|_| ApiProblem::internal())
}

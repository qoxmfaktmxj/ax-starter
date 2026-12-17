//! 사회보험 예상은 권한을 확인한 뒤에만 입력 오류를 반환한다.
use super::access::require_manager;
use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    write,
};
use ax_rules::social_insurance::{
    EstimateError, SocialInsuranceEstimate, SocialInsuranceEstimateInput,
    calculate_social_insurance_estimate,
};
use axum::http::StatusCode;
use serde_json::Value;
use sqlx::PgPool;

fn invalid() -> ApiProblem {
    ApiProblem::invalid("사회보험 귀속월과 보험별 산정 기준액을 확인하세요.")
}

fn calculate(raw: &Value) -> Result<SocialInsuranceEstimate, ApiProblem> {
    // null은 해당 보험 제외이고, 키 누락은 입력 오류다.
    for key in [
        "pensionMonthlyIncome",
        "healthMonthlyRemuneration",
        "employmentMonthlyRemuneration",
    ] {
        if raw.get(key).is_none() {
            return Err(invalid());
        }
    }
    let input: SocialInsuranceEstimateInput =
        serde::Deserialize::deserialize(raw).map_err(|_| invalid())?;
    calculate_social_insurance_estimate(&input).map_err(|e| match e {
        EstimateError::InvalidInput => invalid(),
        EstimateError::UnsupportedMonth => ApiProblem::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "INSURANCE_ESTIMATE_PERIOD",
            "사회보험 예상액은 2025년과 2026년 귀속월을 지원합니다.",
        ),
    })
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    raw: &Value,
) -> Result<SocialInsuranceEstimate, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    require_manager(session, &actor, false)?;
    let result = calculate(raw)?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;
    #[test]
    fn missing_fields_and_invalid_amounts_precede_period_errors() {
        let mut raw = json!({"month":"2027-01","healthMonthlyRemuneration":null,"employmentMonthlyRemuneration":null});
        assert_eq!(calculate(&raw).unwrap_err().code, "VALIDATION");
        raw["pensionMonthlyIncome"] = json!("01");
        assert_eq!(calculate(&raw).unwrap_err().code, "VALIDATION");
        raw["pensionMonthlyIncome"] = Value::Null;
        assert_eq!(
            calculate(&raw).unwrap_err().code,
            "INSURANCE_ESTIMATE_PERIOD"
        );
        raw["month"] = json!("2026-12");
        raw["ignored"] = json!("unused");
        assert_eq!(calculate(&raw).unwrap().total, "0");
    }
}

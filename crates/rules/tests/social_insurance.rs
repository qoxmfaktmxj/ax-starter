#![allow(clippy::unwrap_used)]
use ax_rules::social_insurance::{
    EstimateError, SocialInsuranceEstimateInput, calculate_social_insurance_estimate,
    supports_social_insurance_estimate,
};
use serde::Deserialize;
use serde_json::{Value, json};

#[test]
fn contribution_months_caps_and_precision_match_ts() {
    let data: Value = serde_json::from_str(include_str!("fixtures/social-insurance.json")).unwrap();
    let estimates = data["estimates"].as_array().unwrap();
    assert_eq!(estimates.len(), 79);
    for case in estimates {
        let input = SocialInsuranceEstimateInput::deserialize(&case["input"]).unwrap();
        let result = calculate_social_insurance_estimate(&input).unwrap();
        assert_eq!(json!(result), case["output"], "{input:?}");
    }
    let supported = data["supported"].as_array().unwrap();
    assert_eq!(supported.len(), 6);
    for case in supported {
        let month = case["month"].as_str().unwrap();
        assert_eq!(supports_social_insurance_estimate(month), case["output"]);
    }
}

#[test]
fn rejects_invalid_bases_and_out_of_period() {
    let mut input = SocialInsuranceEstimateInput {
        month: "2027-01".into(),
        pension_monthly_income: None,
        health_monthly_remuneration: None,
        employment_monthly_remuneration: None,
    };
    assert_eq!(
        calculate_social_insurance_estimate(&input).unwrap_err(),
        EstimateError::UnsupportedMonth
    );
    input.month = "2026-01".to_owned();
    for invalid in ["-1", "10.5", "10000000000000000", "01", ""] {
        input.employment_monthly_remuneration = Some(invalid.to_owned());
        assert_eq!(
            calculate_social_insurance_estimate(&input).unwrap_err(),
            EstimateError::InvalidInput
        );
    }
}

//! 사회보험 근로자 부담 예상액. TS packages/core/social-insurance.ts.
use crate::payroll_tax::whole_won;
use ax_kernel::validate::is_iso_date;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInsuranceEstimateInput {
    #[schema(pattern = "^[0-9]{4}-(0[1-9]|1[0-2])$")]
    pub month: String,
    #[schema(required = true, pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub pension_monthly_income: Option<String>,
    #[schema(required = true, pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub health_monthly_remuneration: Option<String>,
    #[schema(required = true, pattern = "^(0|[1-9][0-9]{0,15})$")]
    pub employment_monthly_remuneration: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SocialInsuranceEstimate {
    pub month: String,
    pub national_pension: String,
    pub health_insurance: String,
    pub long_term_care: String,
    pub employment_insurance: String,
    pub total: String,
    pub basis: InsuranceBasis,
    pub rates: InsuranceRates,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InsuranceBasis {
    #[schema(required = true)]
    pub pension_standard_monthly_income: Option<String>,
    #[schema(required = true)]
    pub health_monthly_remuneration: Option<String>,
    #[schema(required = true)]
    pub employment_monthly_remuneration: Option<String>,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct InsuranceRates {
    pub national_pension: PensionRate,
    pub health_insurance: HealthRate,
    pub long_term_care: CareRate,
    pub employment_insurance: EmploymentRate,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PensionRate {
    pub employee_percent: &'static str,
    pub rate_from: &'static str,
    pub limits_from: &'static str,
    pub minimum_monthly_income: String,
    pub maximum_monthly_income: String,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct HealthRate {
    pub employee_percent: &'static str,
    pub effective_from: &'static str,
    pub minimum_total_premium: String,
    pub maximum_total_premium: String,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct CareRate {
    pub income_percent: &'static str,
    pub effective_from: &'static str,
    pub ratio_numerator: String,
    pub ratio_denominator: String,
}
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmploymentRate {
    pub employee_percent: &'static str,
    pub effective_from: &'static str,
}

fn valid_month(month: &str) -> bool {
    month.len() == 7 && is_iso_date(&format!("{month}-01"))
}

pub fn supports_social_insurance_estimate(month: &str) -> bool {
    valid_month(month) && ("2025-01"..="2026-12").contains(&month)
}

fn premium(amount: i128, numerator: i128, denominator: i128) -> i128 {
    amount * numerator / (denominator * 10) * 10
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EstimateError {
    InvalidInput,
    UnsupportedMonth,
}

fn monthly(value: Option<&str>) -> Result<Option<i128>, EstimateError> {
    value
        .map(|text| {
            if !whole_won(text, 16) {
                return Err(EstimateError::InvalidInput);
            }
            text.parse().map_err(|_| EstimateError::InvalidInput)
        })
        .transpose()
}

pub fn calculate_social_insurance_estimate(
    input: &SocialInsuranceEstimateInput,
) -> Result<SocialInsuranceEstimate, EstimateError> {
    let month = input.month.as_str();
    if !valid_month(month) {
        return Err(EstimateError::InvalidInput);
    }
    let pension = monthly(input.pension_monthly_income.as_deref())?;
    let health = monthly(input.health_monthly_remuneration.as_deref())?;
    let employment = monthly(input.employment_monthly_remuneration.as_deref())?;
    if !supports_social_insurance_estimate(month) {
        return Err(EstimateError::UnsupportedMonth);
    }

    let is_2026 = month >= "2026-01";
    let year_start = if is_2026 { "2026-01" } else { "2025-01" };
    let (limits_from, floor, ceiling) = if month >= "2026-07" {
        ("2026-07", 410_000, 6_590_000)
    } else if month >= "2025-07" {
        ("2025-07", 400_000, 6_370_000)
    } else {
        ("2024-07", 390_000, 6_170_000)
    };
    let standard = pension.map(|n| (n / 1000 * 1000).clamp(floor, ceiling));
    let national_pension =
        standard.map_or(0, |n| premium(n, if is_2026 { 475 } else { 450 }, 10_000));
    let (health_rate, minimum, maximum) = if is_2026 {
        (719, 20_160, 9_183_480)
    } else {
        (709, 19_780, 9_008_340)
    };
    let health_insurance = health.map_or(0, |n| {
        premium(n, health_rate, 20_000).clamp(minimum / 2, maximum / 2)
    });
    let (numerator, denominator, care_from) = if month >= "2026-11" {
        (1314, 10_000, "2026-11")
    } else {
        (
            if is_2026 { 9448 } else { 9182 },
            health_rate * 100,
            year_start,
        )
    };
    let long_term_care = premium(health_insurance, numerator, denominator);
    let employment_insurance = employment.map_or(0, |n| premium(n, 9, 1000));
    Ok(SocialInsuranceEstimate {
        month: month.to_owned(),
        national_pension: national_pension.to_string(),
        health_insurance: health_insurance.to_string(),
        long_term_care: long_term_care.to_string(),
        employment_insurance: employment_insurance.to_string(),
        total: (national_pension + health_insurance + long_term_care + employment_insurance)
            .to_string(),
        basis: InsuranceBasis {
            pension_standard_monthly_income: standard.map(|n| n.to_string()),
            health_monthly_remuneration: input.health_monthly_remuneration.clone(),
            employment_monthly_remuneration: input.employment_monthly_remuneration.clone(),
        },
        rates: InsuranceRates {
            national_pension: PensionRate {
                employee_percent: if is_2026 { "4.75" } else { "4.5" },
                rate_from: year_start,
                limits_from,
                minimum_monthly_income: floor.to_string(),
                maximum_monthly_income: ceiling.to_string(),
            },
            health_insurance: HealthRate {
                employee_percent: if is_2026 { "3.595" } else { "3.545" },
                effective_from: year_start,
                minimum_total_premium: minimum.to_string(),
                maximum_total_premium: maximum.to_string(),
            },
            long_term_care: CareRate {
                income_percent: if is_2026 { "0.9448" } else { "0.9182" },
                effective_from: care_from,
                ratio_numerator: numerator.to_string(),
                ratio_denominator: denominator.to_string(),
            },
            employment_insurance: EmploymentRate {
                employee_percent: "0.9",
                effective_from: "2025-01",
            },
        },
    })
}

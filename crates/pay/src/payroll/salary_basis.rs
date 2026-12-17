//! 귀속월 중 재직 기간의 기본급 구간과 조직 이동을 확인한다.
use ax_kernel::{
    ApiProblem, command,
    db::{Tx, db_error},
    time::iso_date,
    validate::parse_id,
};
use ax_rules::{attendance::parse_date, day_work::month_end};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{calculation::whole_won_salary, input::SalaryProration, service::Staff};
use crate::payroll_profiles::basis::{SalaryResolution, resolve_payroll_salary};

pub(super) const SCOPE_ISSUE: &str = "조회 범위 안에서 해당 월의 급여 기준을 확인할 수 없습니다.";
const VERSION_ISSUE: &str = "급여 기준이 변경되었습니다. 다시 조회하고 계산하세요.";

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollSalarySegment {
    pub profile_id: String,
    pub row_version: i32,
    pub monthly_salary: String,
    pub effective_from: String,
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(untagged)]
pub enum PayrollSalaryBasis {
    Blocked {
        #[schema(pattern = "^blocked$")]
        status: &'static str,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Available {
        #[schema(pattern = "^(single|proration)$")]
        status: &'static str,
        version: String,
        segments: Vec<PayrollSalarySegment>,
        suggested_amount: String,
    },
}

impl PayrollSalaryBasis {
    pub(super) fn blocked(reason: &str) -> Self {
        Self::Blocked {
            status: "blocked",
            reason: reason.into(),
        }
    }
    pub(super) fn version(&self) -> Option<&str> {
        match self {
            Self::Available { version, .. } => Some(version),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayrollSalaryBasisEvidence {
    pub version: String,
    pub segments: Vec<PayrollSalarySegment>,
    pub base_amount: String,
    pub method: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reference: Option<String>,
}

fn days(from: &str, to: &str) -> Result<i128, ApiProblem> {
    let start = parse_date(from).ok_or_else(ApiProblem::internal)?;
    let end = parse_date(to).ok_or_else(ApiProblem::internal)?;
    if start > end {
        return Err(ApiProblem::internal());
    }
    Ok(i128::from((end - start).whole_days() + 1))
}

pub fn monthly_salary_basis(
    segments: Vec<PayrollSalarySegment>,
    from: &str,
    to: &str,
) -> Result<PayrollSalaryBasis, ApiProblem> {
    let mut numerator = 0_i128;
    let mut inputs = Vec::with_capacity(segments.len());
    for s in &segments {
        let Some(salary) = whole_won_salary(Some(&s.monthly_salary)) else {
            return Ok(PayrollSalaryBasis::blocked(
                "급여 기준에서 월 기본급을 원 단위로 등록하세요.",
            ));
        };
        numerator +=
            salary.parse::<i128>().map_err(|_| ApiProblem::internal())? * days(&s.from, &s.to)?;
        inputs.push(json!([s.profile_id, salary, s.from, s.to]));
    }
    let single = matches!(segments.as_slice(),[s] if s.from==from && s.to==to);
    // 귀속월 밖에서 바뀐 이력 버전은 월중 산정 근거에 포함하지 않는다.
    Ok(PayrollSalaryBasis::Available {
        status: if single { "single" } else { "proration" },
        version: command::digest(&serde_json::Value::Array(inputs)),
        segments,
        suggested_amount: (numerator / days(from, to)?).to_string(),
    })
}

async fn period_in_scope(
    tx: &mut Tx,
    person: &Staff,
    start: Date,
    end: Date,
    org: Uuid,
) -> Result<bool, ApiProblem> {
    let movements = sqlx::query!(
        r#"SELECT effective_date,before_assignment->>'orgId' AS "before_org!",after_assignment->>'orgId' AS "after_org!"
           FROM hr_appointments WHERE employee_id=$1 AND before_assignment->>'orgId'<>after_assignment->>'orgId'
           ORDER BY effective_date,applied_at,id"#,
        person.id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let initial = movements
        .iter()
        .rev()
        .find(|m| m.effective_date <= start)
        .map(|m| m.after_org.as_str())
        .or_else(|| movements.first().map(|m| m.before_org.as_str()));
    let scope = org.to_string();
    Ok(initial.map_or(person.org_id == org, |id| id == scope)
        && !movements
            .iter()
            .any(|m| m.effective_date > start && m.effective_date <= end && m.after_org != scope))
}

pub(super) async fn outside_scope(
    tx: &mut Tx,
    scope: Option<Uuid>,
    basis: Option<&PayrollSalaryBasis>,
    evidence: Option<&PayrollSalaryBasisEvidence>,
) -> Result<bool, ApiProblem> {
    let Some(org) = scope else { return Ok(false) };
    if matches!(basis,Some(PayrollSalaryBasis::Blocked{reason,..}) if reason==SCOPE_ISSUE) {
        return Ok(true);
    }
    let Some(evidence) = evidence else {
        return Ok(false);
    };
    let unique = evidence
        .segments
        .iter()
        .map(|s| s.profile_id.as_str())
        .collect::<HashSet<_>>();
    if unique.is_empty() {
        return Ok(true);
    }
    let ids = unique
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let rows = sqlx::query_scalar!(
        "SELECT id FROM payroll_profiles WHERE org_id=$1 AND id=ANY($2)",
        org,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(rows.len() != ids.len())
}

pub(super) async fn read_basis(
    tx: &mut Tx,
    person: &Staff,
    month: &str,
    scope: Option<Uuid>,
) -> Result<PayrollSalaryBasis, ApiProblem> {
    let from = format!("{month}-01");
    let to = month_end(&from);
    let start = parse_date(&from)
        .ok_or_else(ApiProblem::internal)?
        .max(person.hire_date);
    let mut end = parse_date(&to).ok_or_else(ApiProblem::internal)?;
    if let Some(retired) = person.retired_on {
        end = end.min(retired)
    }
    if start > end {
        return Ok(PayrollSalaryBasis::blocked(
            "재직 기간에 해당하는 급여 귀속월을 선택하세요.",
        ));
    }
    if let Some(org) = scope
        && !period_in_scope(tx, person, start, end, org).await?
    {
        return Ok(PayrollSalaryBasis::blocked(SCOPE_ISSUE));
    }
    match resolve_payroll_salary(tx, person.id, start, end, scope).await? {
        SalaryResolution::Reason(reason) => Ok(PayrollSalaryBasis::blocked(reason)),
        SalaryResolution::Basis(basis) => {
            let segments = basis
                .segments
                .into_iter()
                .map(|s| PayrollSalarySegment {
                    profile_id: s.profile_id.to_string(),
                    row_version: s.row_version,
                    monthly_salary: format!("{:.2}", s.monthly_salary),
                    effective_from: iso_date(s.effective_from),
                    from: iso_date(s.from),
                    to: iso_date(s.to),
                })
                .collect();
            monthly_salary_basis(segments, &from, &to)
        }
    }
}

pub fn verify_salary_basis(
    current: PayrollSalaryBasis,
    version_input: Option<&str>,
    proration: Option<&SalaryProration>,
) -> Result<PayrollSalaryBasisEvidence, ApiProblem> {
    let invalid = |code: &str, message: &str| {
        ApiProblem::new(StatusCode::UNPROCESSABLE_ENTITY, code, message)
    };
    let (version, segments, suggested, status) = match current {
        PayrollSalaryBasis::Blocked { reason, .. } => {
            return Err(invalid("PAYROLL_BASIS_REQUIRED", &reason));
        }
        PayrollSalaryBasis::Available {
            version,
            segments,
            suggested_amount,
            status,
        } => (version, segments, suggested_amount, status),
    };
    if version_input.is_some_and(|v| v != version)
        || proration.is_some_and(|p| p.version != version)
    {
        return Err(ApiProblem::conflict(VERSION_ISSUE, "PAYROLL_BASIS_STALE"));
    }
    if status == "proration" && proration.is_none() {
        return Err(invalid(
            "PAYROLL_PRORATION_REQUIRED",
            "월중 변경 또는 재직 기간의 기본급과 산정 근거를 확인하세요.",
        ));
    }
    if status == "single" && proration.is_some() {
        return Err(invalid(
            "PAYROLL_PRORATION_NOT_APPLICABLE",
            "한 가지 급여 기준이 적용되는 월에는 안분 금액을 입력할 수 없습니다.",
        ));
    }
    Ok(PayrollSalaryBasisEvidence {
        version,
        segments,
        base_amount: proration.map_or(suggested, |p| p.amount.clone()),
        method: if proration.is_some() {
            "reviewed-proration"
        } else {
            "single"
        }
        .into(),
        reference: proration.map(|p| p.reference.clone()),
    })
}

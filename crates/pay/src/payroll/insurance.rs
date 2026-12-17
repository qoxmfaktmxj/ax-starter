//! 사회보험 고지는 사원, 귀속월, 보험 종류별 새 버전으로 추가한다.
use super::{
    amounts::won,
    dto::PayrollInsuranceNotice,
    input::{PayrollInsuranceAdjustment, SaveInsuranceNotice},
    service::Staff,
};
use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::iso_date,
    version,
};
use serde_json::{Value, json};
use sqlx::types::Json;
use std::collections::HashMap;
use uuid::Uuid;

pub(super) async fn current_notices(
    tx: &mut Tx,
    org_id: Uuid,
    ids: &[Uuid],
    month: &str,
) -> Result<HashMap<Uuid, Vec<PayrollInsuranceNotice>>, ApiProblem> {
    let mut result = HashMap::<Uuid, Vec<PayrollInsuranceNotice>>::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let rows = sqlx::query!(
        r#"SELECT DISTINCT ON (employee_id,kind) id,employee_id,kind,month,row_version,basis_amount::text AS "basis_amount?",
            reference,ordinary_amount::text AS "ordinary_amount!",adjustments AS "adjustments: Json<Vec<PayrollInsuranceAdjustment>>"
           FROM payroll_insurance_notices WHERE org_id=$1 AND month=$2 AND employee_id=ANY($3)
           ORDER BY employee_id,kind,row_version DESC"#,
        org_id,
        month,
        ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for row in rows {
        let mut total = won(&row.ordinary_amount)?;
        for adjustment in &row.adjustments.0 {
            total += won(&adjustment.amount)?
        }
        result
            .entry(row.employee_id)
            .or_default()
            .push(PayrollInsuranceNotice {
                id: row.id.to_string(),
                kind: row.kind,
                row_version: row.row_version,
                month: row.month,
                basis_amount: row.basis_amount,
                reference: row.reference,
                ordinary_amount: row.ordinary_amount,
                adjustments: row.adjustments.0,
                total_amount: total.to_string(),
            });
    }
    Ok(result)
}

pub(super) async fn save_notice(
    tx: &mut Tx,
    actor_id: Uuid,
    employee: &Staff,
    input: &SaveInsuranceNotice,
) -> Result<Value, ApiProblem> {
    let month = input.month.as_str();
    if month < &iso_date(employee.hire_date)[..7] || employee.after_retirement(month) {
        return Err(ApiProblem::invalid(
            "재직 기간에 해당하는 급여 귀속월을 선택하세요.",
        ));
    }
    if input
        .adjustments
        .iter()
        .any(|r| r.source_month.as_str() > month)
    {
        return Err(ApiProblem::invalid(
            "정산 대상월은 급여 귀속월 이후일 수 없습니다.",
        ));
    }
    let run = sqlx::query!(
        "SELECT org_id,finalized_at FROM payroll_runs WHERE employee_id=$1 AND month=$2",
        employee.id,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if run.as_ref().is_some_and(|r| r.finalized_at.is_some()) {
        return Err(ApiProblem::conflict(
            "확정한 급여의 보험 고지는 변경할 수 없습니다.",
            "PAYROLL_INSURANCE_FINALIZED",
        ));
    }
    let previous = sqlx::query!(
        "SELECT org_id,row_version FROM payroll_insurance_notices WHERE employee_id=$1 AND month=$2 AND kind=$3
         ORDER BY row_version DESC LIMIT 1",
        employee.id,
        month,
        input.kind
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if run.is_some_and(|r| r.org_id != employee.org_id)
        || previous
            .as_ref()
            .is_some_and(|p| p.org_id != employee.org_id)
    {
        return Err(ApiProblem::conflict(
            "이전 소속 급여의 보험 고지 여부를 확인하세요.",
            "PAYROLL_INSURANCE_ORG",
        ));
    }
    let previous = previous.map(|p| p.row_version);
    if previous.map(i64::from) != input.row_version {
        return Err(ApiProblem::conflict(
            "보험 고지가 변경되었습니다. 다시 조회하세요.",
            "PAYROLL_INSURANCE_STALE",
        ));
    }
    let id = sqlx::query_scalar!(
        "INSERT INTO payroll_insurance_notices(employee_id,org_id,kind,month,row_version,basis_amount,reference,ordinary_amount,adjustments,confirmed_by)
         VALUES($1,$2,$3,$4,$5,$6::text::numeric,$7,$8::text::numeric,$9,$10) RETURNING id",
        employee.id,
        employee.org_id,
        input.kind,
        month,
        version::next(previous.unwrap_or(0))?,
        input.basis_amount,
        input.reference,
        input.ordinary_amount,
        json!(input.adjustments),
        actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":id}))
}

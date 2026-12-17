//! 기본급과 과세 프로필이 공유하는 조회, 입력 경계.
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    time::{iso_date, js_iso_string},
    validate::{Fields, is_iso_date},
};
use serde::Serialize;
use time::{Date, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

// TS contracts/day-work.ts workDate. ISO 날짜와 업무 범위 위반을 별도로 보고한다.
pub(crate) fn work_date(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    if !is_iso_date(value) {
        f.fail(key, "Invalid ISO date");
    }
    if !("1900-01-01"..="9998-12-31").contains(&value) {
        f.fail(key, "Invalid input");
    }
    Some(value.to_owned())
}

pub(crate) fn instant(at: OffsetDateTime) -> Result<String, ApiProblem> {
    js_iso_string(at.unix_timestamp_nanos().div_euclid(1_000_000) as i64)
        .ok_or_else(ApiProblem::internal)
}

pub(crate) struct Employee {
    pub id: Uuid,
    pub org_id: Uuid,
    hire_date: Date,
    retired_on: Option<Date>,
}

impl Employee {
    pub fn check_effective_from(&self, date: &str) -> Result<(), ApiProblem> {
        if date < iso_date(self.hire_date).as_str()
            || self.retired_on.is_some_and(|d| date > iso_date(d).as_str())
        {
            return Err(ApiProblem::invalid(
                "입사일과 마지막 재직일 사이의 효력일을 입력하세요.",
            ));
        }
        Ok(())
    }
}

pub(crate) fn employee_missing() -> ApiProblem {
    ApiProblem::not_found("사원을 찾을 수 없습니다.")
}

pub(crate) async fn scoped_employee(
    tx: &mut Tx,
    id: Uuid,
    org_id: Option<Uuid>,
    writing: bool,
) -> Result<Employee, ApiProblem> {
    let employee = if writing {
        sqlx::query_as!(
            Employee,
            "SELECT id,org_id,hire_date,retired_on FROM employees
             WHERE id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR org_id=$2) FOR UPDATE",
            id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Employee,
            "SELECT id,org_id,hire_date,retired_on FROM employees
             WHERE id=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR org_id=$2)",
            id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
    };
    employee
        .map_err(|e| db_error(&e))?
        .ok_or_else(employee_missing)
}

pub(crate) async fn audit_read(
    tx: &mut Tx,
    actor: &Actor,
    action: &str,
    employee_id: Uuid,
) -> Result<(), ApiProblem> {
    let mut event = AuditEvent::new(actor, action, AuditOutcome::Success);
    event.subject_ids.push(employee_id.to_string());
    audit::write(tx, event).await
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PayrollProfileResult {
    pub id: Uuid,
    pub row_version: i32,
}

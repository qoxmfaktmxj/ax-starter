//! TS `packages/server/payroll-profiles/basis.ts`의 `initializePayrollSalary`, `resolvePayrollSalary`.
//! 현재 급여 SQL 조각(`currentPayrollSalaryColumn`)은 ax-org가 읽기로 가진다(`ax_org::employees::current_salary_sql`).

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    money::Money,
    time::{business_date, server_time},
};
use ax_org::ports::InitialSalary;
use time::Date;
use uuid::Uuid;

const NO_START: &str = "귀속기간 시작일에 효력이 있는 기본급 근거가 없습니다.";
const OUT_OF_SCOPE: &str = "조회 범위 안에서 해당 월의 급여 기준을 확인할 수 없습니다.";
const NOT_POSITIVE: &str = "귀속기간에 적용할 양수 기본급을 확인하세요.";

/// 귀속기간 안에서 한 기본급이 적용되는 구간(TS `PayrollSalaryBasis.segments`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalarySegment {
    pub profile_id: Uuid,
    pub row_version: i32,
    pub monthly_salary: Money,
    pub effective_from: Date,
    pub from: Date,
    pub to: Date,
}

/// 귀속기간 시작일의 기본급과 기간 안 구간(TS `PayrollSalaryBasis`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SalaryBasis {
    pub profile_id: Uuid,
    pub row_version: i32,
    pub monthly_salary: Money,
    pub effective_from: Date,
    pub segments: Vec<SalarySegment>,
}

/// TS `{ basis } | { reason }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SalaryResolution {
    Basis(SalaryBasis),
    Reason(&'static str),
}

struct Profile {
    id: Uuid,
    row_version: i32,
    monthly_salary: Money,
    effective_from: Date,
    org_id: Uuid,
}

/// TS `initializePayrollSalary`. 급여가 없으면 아무 일도 하지 않는다. 효력일은 입사일과 오늘(업무 시간대,
/// DB 서버 시각) 중 늦은 날이다.
pub async fn initialize_payroll_salary(
    tx: &mut Tx,
    input: InitialSalary,
) -> Result<(), ApiProblem> {
    let Some(monthly_salary) = input.monthly_salary else {
        return Ok(());
    };
    let today = business_date(server_time(tx).await?);
    sqlx::query_file!(
        "src/payroll_profiles/sql/initialize.sql",
        input.employee_id,
        input.org_id,
        input.actor_id,
        monthly_salary,
        input.hire_date.max(today)
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

/// TS `resolvePayrollSalary`. 시작일에 효력이 있는 ACTIVE 기본급과 기간 안에서 시작하는 변경을 모은다.
/// 시작일 근거가 없거나 `from > to`, 조회 범위(`org_scope`) 밖 조직의 기본급, 0 이하 기본급은 이유를 돌려준다.
/// 구간은 다음 기본급 효력일 전날까지이고, 첫 구간은 `from`, 마지막 구간은 `to`에서 끊는다.
pub async fn resolve_payroll_salary(
    tx: &mut Tx,
    employee_id: Uuid,
    from: Date,
    to: Date,
    org_scope: Option<Uuid>,
) -> Result<SalaryResolution, ApiProblem> {
    let first = sqlx::query_file_as!(
        Profile,
        "src/payroll_profiles/sql/first.sql",
        employee_id,
        from
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let Some(first) = first.filter(|_| from <= to) else {
        return Ok(SalaryResolution::Reason(NO_START));
    };
    let changes = sqlx::query_file_as!(
        Profile,
        "src/payroll_profiles/sql/changes.sql",
        employee_id,
        from,
        to
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let (profile_id, row_version, monthly_salary, effective_from) = (
        first.id,
        first.row_version,
        first.monthly_salary,
        first.effective_from,
    );
    let active: Vec<Profile> = std::iter::once(first).chain(changes).collect();
    if org_scope.is_some_and(|scope| active.iter().any(|row| row.org_id != scope)) {
        return Ok(SalaryResolution::Reason(OUT_OF_SCOPE));
    }
    if active.iter().any(|row| row.monthly_salary <= Money::ZERO) {
        return Ok(SalaryResolution::Reason(NOT_POSITIVE));
    }
    let mut segments = Vec::with_capacity(active.len());
    for (index, row) in active.iter().enumerate() {
        let end = match active.get(index + 1) {
            Some(next) => next
                .effective_from
                .previous_day()
                .ok_or_else(ApiProblem::internal)?,
            None => to,
        };
        segments.push(SalarySegment {
            profile_id: row.id,
            row_version: row.row_version,
            monthly_salary: row.monthly_salary,
            effective_from: row.effective_from,
            from: if index == 0 { from } else { row.effective_from },
            to: end,
        });
    }
    Ok(SalaryResolution::Basis(SalaryBasis {
        profile_id,
        row_version,
        monthly_salary,
        effective_from,
        segments,
    }))
}

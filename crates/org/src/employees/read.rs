//! TS `packages/server/employees/service.ts:37-45` `scopeSql`, `:149-190` `getEmployee`.

use ax_auth::policy::{can, project_employee, salary_read_audit};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    db::db_error,
    time::BUSINESS_TIME_ZONE,
    validate::pg_uuid,
};
use serde_json::{Map, Value};
use sqlx::PgPool;
use uuid::Uuid;

/// 사원 행 범위(TS `scopeSql`). ALL은 조건이 없고, ORG는 계정 조직, SELF는 계정 사원이다.
/// 조직이나 사원이 없는 ORG, SELF 계정과 그 밖의 범위는 [`ScopeFilter::Denied`]다.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScopeFilter {
    All,
    Org(Uuid),
    Employee(Uuid),
    Denied,
}

impl ScopeFilter {
    /// SQL 바인드 `(org_id, employee_id)`. ALL은 둘 다 `None`이다. Denied는 403 "접근 범위가 없습니다".
    pub fn binds(self) -> Result<(Option<Uuid>, Option<Uuid>), ApiProblem> {
        match self {
            Self::All => Ok((None, None)),
            Self::Org(org) => Ok((Some(org), None)),
            Self::Employee(employee) => Ok((None, Some(employee))),
            Self::Denied => Err(ApiProblem::forbidden("접근 범위가 없습니다")),
        }
    }
}

/// TS `scopeSql(ctx)`. Actor는 언제나 사용자 문맥이다.
pub fn scope_filter(actor: &Actor) -> ScopeFilter {
    match (actor.data_scope, actor.org_id, actor.employee_id) {
        (DataScope::All, _, _) => ScopeFilter::All,
        (DataScope::Org, Some(org), _) => ScopeFilter::Org(org),
        (DataScope::SelfOnly, _, Some(employee)) => ScopeFilter::Employee(employee),
        _ => ScopeFilter::Denied,
    }
}

/// `getEmployee`가 조회 전에 하는 판정: 조회 권한(`emp.read`, 내보내기는 `emp.export`) 403
/// "조회 권한이 없습니다", 다음으로 행 범위 403. 범위 바인드를 돌려준다.
pub fn read_scope(
    actor: &Actor,
    for_export: bool,
) -> Result<(Option<Uuid>, Option<Uuid>), ApiProblem> {
    let permission = if for_export {
        Permission::EmpExport
    } else {
        Permission::EmpRead
    };
    if !can(actor, permission) {
        return Err(ApiProblem::forbidden("조회 권한이 없습니다"));
    }
    scope_filter(actor).binds()
}

/// 경로의 사원 id(TS는 원문을 그대로 SQL에 넘긴다). Postgres가 받지 않는 값이면 `getEmployee`처럼 권한과
/// 범위를 먼저 본 뒤 질의 오류 500이다.
pub fn path_id(actor: &Actor, raw: &str) -> Result<Uuid, ApiProblem> {
    match pg_uuid(raw) {
        Some(id) => Ok(id),
        None => {
            read_scope(actor, false)?;
            tracing::error!("invalid input syntax for type uuid");
            Err(ApiProblem::internal())
        }
    }
}

/// 사원 행과 조직 이름, 현재 급여(get.sql, query/rows.sql의 열).
pub(super) struct EmployeeRecord {
    pub id: Uuid,
    pub employee_no: String,
    pub name: String,
    pub org_id: Uuid,
    pub org_name: String,
    pub position: String,
    pub hire_date: String,
    pub status: String,
    pub retired_on: Option<String>,
    pub email: String,
    pub monthly_salary: Option<String>,
    pub row_version: i32,
}

impl EmployeeRecord {
    /// EmployeeRow 키 순서(service.ts:124-137, :173-186)로 만들고 필드 권한으로 투영한다.
    /// retiredOn은 값이 있을 때만 둔다.
    pub(super) fn project(self, actor: &Actor, for_export: bool) -> Value {
        let mut value = Map::new();
        value.insert("id".to_owned(), self.id.to_string().into());
        value.insert("employeeNo".to_owned(), self.employee_no.into());
        value.insert("name".to_owned(), self.name.into());
        value.insert("orgId".to_owned(), self.org_id.to_string().into());
        value.insert("orgName".to_owned(), self.org_name.into());
        value.insert("position".to_owned(), self.position.into());
        value.insert("hireDate".to_owned(), self.hire_date.into());
        value.insert("status".to_owned(), self.status.into());
        if let Some(retired_on) = self.retired_on {
            value.insert("retiredOn".to_owned(), retired_on.into());
        }
        value.insert("email".to_owned(), self.email.into());
        value.insert("monthlySalary".to_owned(), self.monthly_salary.into());
        value.insert("rowVersion".to_owned(), self.row_version.into());
        project_employee(actor, Value::Object(value), for_export)
    }
}

/// TS `getEmployee`. 범위 안의 삭제되지 않은 사원 한 명을 필드 권한으로 투영한다. 없으면 404
/// "사원을 찾을 수 없습니다". 급여 열을 읽을 수 있고 내보내기가 아니면 부를 때마다
/// `employee.sensitive_read` 감사를 트랜잭션 밖에서 남긴다(TS `writeAudit`, :169-170).
pub async fn get_employee(
    pool: &PgPool,
    actor: &Actor,
    id: Uuid,
    for_export: bool,
) -> Result<Value, ApiProblem> {
    let (org, employee) = read_scope(actor, for_export)?;
    let row = sqlx::query_file_as!(
        EmployeeRecord,
        "src/employees/sql/get.sql",
        id,
        org,
        employee,
        BUSINESS_TIME_ZONE
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::not_found("사원을 찾을 수 없습니다"))?;
    if salary_read_audit(actor, for_export) {
        let mut event = AuditEvent::new(actor, "employee.sensitive_read", AuditOutcome::Success);
        event.subject_ids = vec![id.to_string()];
        audit::write_failure(pool, event).await?;
    }
    Ok(row.project(actor, for_export))
}

#[cfg(test)]
mod tests {
    use super::super::salary_sql::current_salary_sql;

    /// get.sql의 급여 열은 공유 조각과 같은 문장이다(Task 4.3, Phase 9가 조각을 쓴다).
    #[test]
    fn get_sql_uses_the_shared_salary_fragment() {
        let sql = include_str!("sql/get.sql");
        assert!(sql.contains(&current_salary_sql().replace("$tz", "$4")));
    }
}

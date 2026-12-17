//! TS packages/server/payroll/access.ts. 세션과 재조회한 역할이 모두 급여 필드를 허용해야 한다.
use ax_auth::policy::{Field, FieldGrant, for_role};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    write,
};
use uuid::Uuid;

pub fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("급여 업무 권한을 확인하세요.")
}

fn salary_access(
    session: Option<FieldGrant>,
    current: Option<FieldGrant>,
    writing: bool,
) -> Result<bool, ApiProblem> {
    let (Some(session), Some(current)) = (session, current) else {
        return Err(forbidden());
    };
    let can_write = session.write && current.write;
    if !session.read || !current.read || (writing && !can_write) {
        return Err(forbidden());
    }
    Ok(can_write)
}

pub(crate) fn manager_access(
    session: &Actor,
    current: &Actor,
    writing: bool,
) -> Result<bool, ApiProblem> {
    write::require_grant(session, current, Permission::PayrollManage)?;
    if !matches!(current.data_scope, DataScope::All | DataScope::Org) {
        return Err(forbidden());
    }
    let salary = |actor: &Actor| {
        for_role(&actor.role_code)
            .field_grants
            .get(&Field::Salary)
            .copied()
    };
    salary_access(salary(session), salary(current), writing)
}

pub fn require_manager(session: &Actor, current: &Actor, writing: bool) -> Result<(), ApiProblem> {
    manager_access(session, current, writing).map(|_| ())
}

pub(crate) fn scoped_org(current: &Actor) -> Result<Option<Uuid>, ApiProblem> {
    match current.data_scope {
        DataScope::All => Ok(None),
        DataScope::Org => current.org_id.map(Some).ok_or_else(forbidden),
        _ => Err(forbidden()),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    #[test]
    fn read_only_salary_on_either_side_disables_changes() {
        let admin = for_role("HR_ADMIN").field_grants[&Field::Salary];
        let read_only = FieldGrant {
            read: true,
            write: false,
            export: false,
        };
        assert!(matches!(
            salary_access(Some(admin), Some(admin), true),
            Ok(true)
        ));
        for (session, current) in [(read_only, admin), (admin, read_only)] {
            assert!(matches!(
                salary_access(Some(session), Some(current), false),
                Ok(false)
            ));
            assert_eq!(
                salary_access(Some(session), Some(current), true)
                    .unwrap_err()
                    .status,
                403
            );
        }
        assert_eq!(
            salary_access(None, Some(admin), false).unwrap_err().status,
            403
        );
        assert_eq!(
            salary_access(Some(admin), None, false).unwrap_err().status,
            403
        );
    }
}

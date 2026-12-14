#![allow(clippy::unwrap_used, clippy::expect_used)]

//! TS `packages/core/authz.ts`와의 역할 정책, 필드 투영 동등성. 벡터는
//! `pnpm exec tsx scripts/policy-vectors.mjs`가 만든다.

use std::collections::BTreeSet;

use ax_auth::policy::{self, Field};
use ax_kernel::actor::{Actor, DataScope, Permission};
use serde::Deserialize;
use serde_json::Value;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vectors {
    chat_roles: Vec<String>,
    roles: Vec<RoleVector>,
    projections: Vec<Projection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RoleVector {
    role: String,
    /// TS `[...policy.permissions]`: Set 삽입 순서 그대로다.
    permissions: Vec<Permission>,
    field_grants: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Projection {
    role: String,
    for_export: bool,
    input: Value,
    output: Value,
    audit_salary_read: bool,
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!("fixtures/policy-vectors.json")).unwrap()
}

fn actor(role: &str) -> Actor {
    Actor {
        actor_id: Uuid::nil(),
        user_id: "u".to_owned(),
        session_id: "s".to_owned(),
        role_code: role.to_owned(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        permissions: policy::for_role(role).permissions,
        authz_version: 1,
        correlation_id: Uuid::nil(),
    }
}

#[test]
fn role_policies_match_ts() {
    let vectors = vectors();
    assert_eq!(vectors.roles.len(), 11, "역할 10개와 정책 없는 역할 1개");
    for expected in vectors.roles {
        let actual = policy::for_role(&expected.role);
        assert_eq!(
            actual.permissions,
            expected
                .permissions
                .iter()
                .copied()
                .collect::<BTreeSet<_>>(),
            "{}",
            expected.role
        );
        // /api/me는 이 순서로 내보낸다(화면이 그대로 나열한다).
        assert_eq!(
            policy::ordered_permissions(&expected.role),
            expected.permissions,
            "{}",
            expected.role
        );
        assert_eq!(
            serde_json::to_value(&actual.field_grants).unwrap(),
            expected.field_grants,
            "{}",
            expected.role
        );
    }
}

#[test]
fn attendance_self_derives_six_permissions_and_chat_for_chat_roles() {
    let derived = [
        Permission::BenefitsSelf,
        Permission::PayrollSelf,
        Permission::LeaveSelf,
        Permission::TrainingSelf,
        Permission::PerformanceSelf,
        Permission::PersonnelSelf,
    ];
    let vectors = vectors();
    assert_eq!(policy::CHAT_ROLES, vectors.chat_roles.as_slice());
    for expected in &vectors.roles {
        let permissions = policy::for_role(&expected.role).permissions;
        let attendance = permissions.contains(&Permission::AttendanceSelf);
        for permission in derived {
            assert_eq!(
                permissions.contains(&permission),
                attendance,
                "{} {permission:?}",
                expected.role
            );
        }
        let chat = attendance && vectors.chat_roles.contains(&expected.role);
        assert_eq!(
            permissions.contains(&Permission::ChatUse),
            chat,
            "{}",
            expected.role
        );
    }
    assert!(
        !policy::for_role("FINANCE_MANAGER")
            .permissions
            .contains(&Permission::PayrollSelf)
    );
    assert!(
        policy::for_role("PURCHASER")
            .permissions
            .contains(&Permission::ChatUse)
    );
}

#[test]
fn employee_projection_matches_ts() {
    let vectors = vectors();
    assert_eq!(vectors.projections.len(), 44);
    for case in vectors.projections {
        let actor = actor(&case.role);
        assert_eq!(
            policy::project_employee(&actor, case.input, case.for_export),
            case.output,
            "{} export={}",
            case.role,
            case.for_export
        );
        assert_eq!(
            policy::salary_read_audit(&actor, case.for_export),
            case.audit_salary_read,
            "{} export={}",
            case.role,
            case.for_export
        );
    }
}

#[test]
fn field_reads_follow_the_role_not_the_listed_permissions() {
    // TS ctx.fieldGrants는 policyForRole(roleCode)에서 온다.
    let mut hr = actor("HR_ADMIN");
    hr.permissions.clear();
    assert!(policy::can_read_field(&hr, Field::Salary, false));
    assert!(!policy::can_read_field(&hr, Field::Evaluation, true));
    assert!(!policy::can(&hr, Permission::EmpRead));
    let manager = actor("ORG_MANAGER");
    assert!(policy::can_read_field(&manager, Field::Contact, true));
    assert!(!policy::can_read_field(&manager, Field::Salary, false));
    assert!(policy::can(&manager, Permission::EmpRead));
}

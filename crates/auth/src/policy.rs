//! 역할 정책과 필드 권한. TS `packages/core/authz.ts`의 `policyForRole`, `can`, `canReadField`,
//! `projectEmployee`와 같다.

use std::collections::{BTreeMap, BTreeSet};

use ax_kernel::actor::{Actor, Permission};
use serde::Serialize;
use serde_json::Value;
use utoipa::ToSchema;

// 필드 그룹(TS `FieldGroup`). OpenAPI 계약(/api/me)에 설명이 들어가지 않도록 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum Field {
    Salary,
    Bank,
    Rrn,
    Evaluation,
    Contact,
    Family,
    Discipline,
}

// 필드 그룹 권한(TS `FieldGrant`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
pub struct FieldGrant {
    pub read: bool,
    pub write: bool,
    pub export: bool,
}

/// 역할 하나의 업무 권한과 필드 권한.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Policy {
    pub permissions: BTreeSet<Permission>,
    pub field_grants: BTreeMap<Field, FieldGrant>,
}

/// `attendance.self`가 있는 역할 중 `chat.use`를 받는 역할(TS `chatRoles`).
pub const CHAT_ROLES: &[&str] = &[
    "PLATFORM_ADMIN",
    "HR_ADMIN",
    "ORG_MANAGER",
    "PURCHASER",
    "PURCHASE_REQUESTER",
    "EDUCATION_REVIEWER",
    "PURCHASE_MANAGER",
];

const ADMIN_PERMISSIONS: &[Permission] = &[
    Permission::PersonnelManage,
    Permission::PersonnelDiscipline,
    Permission::PersonnelContact,
    Permission::PersonnelMilitary,
    Permission::OrgMasterManage,
    Permission::RetirementManage,
    Permission::HrRegisterManage,
    Permission::RecruitingManage,
    Permission::PerformanceManage,
    Permission::BenefitsManage,
    Permission::PayrollManage,
    Permission::LeaveManage,
    Permission::TrainingManage,
    Permission::AttendanceSelf,
    Permission::AttendanceTeam,
    Permission::ChatRetentionManage,
    Permission::MailUse,
    Permission::EmpRead,
    Permission::EmpCreate,
    Permission::EmpUpdate,
    Permission::EmpDelete,
    Permission::EmpExport,
    Permission::FileUpload,
    Permission::FileDownload,
    Permission::FileDelete,
    Permission::AuditRead,
    Permission::OrgManage,
    Permission::ApprovalPolicyManage,
    Permission::PurchaseRequest,
    Permission::EducationDraft,
    Permission::EducationSubmit,
    Permission::ApprovalDecide,
];

const MANAGER_PERMISSIONS: &[Permission] = &[
    Permission::BenefitsManage,
    Permission::LeaveManage,
    Permission::AttendanceSelf,
    Permission::AttendanceTeam,
    Permission::MailUse,
    Permission::EmpRead,
    Permission::EmpCreate,
    Permission::EmpUpdate,
    Permission::EmpExport,
    Permission::FileUpload,
    Permission::FileDownload,
    Permission::EducationDraft,
    Permission::EducationSubmit,
    Permission::ApprovalDecide,
];

/// `attendance.self`가 있으면 더하는 본인 권한.
const SELF_PERMISSIONS: &[Permission] = &[
    Permission::BenefitsSelf,
    Permission::PayrollSelf,
    Permission::LeaveSelf,
    Permission::TrainingSelf,
    Permission::PerformanceSelf,
    Permission::PersonnelSelf,
];

/// TS `policyForRole`. 모르는 역할은 권한이 없다.
pub fn for_role(role_code: &str) -> Policy {
    Policy {
        permissions: ordered_permissions(role_code).into_iter().collect(),
        field_grants: field_grants(role_code),
    }
}

/// 업무 서비스에서 계정을 다시 읽은 후 적용할 역할 권한.
pub fn permissions_for_role(role_code: &str) -> BTreeSet<Permission> {
    for_role(role_code).permissions
}

/// TS `policyForRole(role).permissions`의 Set 삽입 순서 그대로의 목록. `/api/me`가 이 순서로 내보낸다.
pub fn ordered_permissions(role_code: &str) -> Vec<Permission> {
    let mut permissions = base_permissions(role_code);
    if permissions.contains(&Permission::AttendanceSelf) {
        add(&mut permissions, SELF_PERMISSIONS);
        if CHAT_ROLES.contains(&role_code) {
            add(&mut permissions, &[Permission::ChatUse]);
        }
    }
    permissions
}

/// Set.add처럼 처음 나온 위치를 지킨다.
fn add(permissions: &mut Vec<Permission>, more: &[Permission]) {
    for permission in more {
        if !permissions.contains(permission) {
            permissions.push(*permission);
        }
    }
}

/// TS `basePolicy(role).permissions`.
fn base_permissions(role_code: &str) -> Vec<Permission> {
    let permissions: &[Permission] = match role_code {
        "PLATFORM_ADMIN" => {
            let mut permissions = base_permissions("HR_ADMIN");
            add(
                &mut permissions,
                &[
                    Permission::FinanceManage,
                    Permission::AssetsManage,
                    Permission::SalesManage,
                    Permission::ProjectsManage,
                    Permission::ManufacturingManage,
                    Permission::MesExecute,
                    Permission::MaintenanceManage,
                    Permission::SubcontractManage,
                    Permission::PurchaseOrderCreate,
                ],
            );
            return permissions;
        }
        "FINANCE_MANAGER" => &[Permission::FinanceManage, Permission::AssetsManage],
        "PRODUCTION_MANAGER" => &[
            Permission::ManufacturingManage,
            Permission::MesExecute,
            Permission::MaintenanceManage,
            Permission::SubcontractManage,
        ],
        "PRODUCTION_OPERATOR" => &[Permission::MesExecute],
        "SALES_MANAGER" => &[Permission::SalesManage, Permission::ProjectsManage],
        "HR_ADMIN" => ADMIN_PERMISSIONS,
        "ORG_MANAGER" => MANAGER_PERMISSIONS,
        "PURCHASER" => &[
            Permission::PurchaseOrderCreate,
            Permission::MailUse,
            Permission::AttendanceSelf,
        ],
        "PURCHASE_REQUESTER" => &[
            Permission::PurchaseRequest,
            Permission::MailUse,
            Permission::AttendanceSelf,
        ],
        "EDUCATION_REVIEWER" | "PURCHASE_MANAGER" => &[
            Permission::ApprovalDecide,
            Permission::MailUse,
            Permission::AttendanceSelf,
        ],
        _ => &[],
    };
    let mut ordered = Vec::new();
    add(&mut ordered, permissions);
    ordered
}

/// TS `basePolicy(role).fieldGrants`. PLATFORM_ADMIN은 HR_ADMIN과 같다.
fn field_grants(role_code: &str) -> BTreeMap<Field, FieldGrant> {
    let grant = |read, write, export| FieldGrant {
        read,
        write,
        export,
    };
    match role_code {
        "PLATFORM_ADMIN" | "HR_ADMIN" => BTreeMap::from([
            (Field::Salary, grant(true, true, true)),
            (Field::Evaluation, grant(true, true, false)),
            (Field::Contact, grant(true, true, true)),
        ]),
        "ORG_MANAGER" => BTreeMap::from([(Field::Contact, grant(true, true, true))]),
        _ => BTreeMap::new(),
    }
}

/// TS `can`: 요청 시점 Actor의 권한.
pub fn can(actor: &Actor, permission: Permission) -> bool {
    actor.permissions.contains(&permission)
}

/// TS `canReadField`. 필드 권한은 Actor 역할의 정책에서 온다(TS `ctx.fieldGrants`).
pub fn can_read_field(actor: &Actor, field: Field, for_export: bool) -> bool {
    for_role(&actor.role_code)
        .field_grants
        .get(&field)
        .is_some_and(|grant| grant.read && (!for_export || grant.export))
}

/// 사원 조회가 `employee.sensitive_read` 감사를 남겨야 하는지
/// (`packages/server/employees/service.ts`의 `canReadField(ctx, "salary") && !forExport`).
pub fn salary_read_audit(actor: &Actor, for_export: bool) -> bool {
    can_read_field(actor, Field::Salary, false) && !for_export
}

/// TS `projectEmployee`. 읽을 수 없는 `email`, `monthlySalary`는 키를 지운다.
/// 남는 두 키는 TS 객체 전개처럼 다른 키 뒤에 둔다.
pub fn project_employee(actor: &Actor, row: Value, for_export: bool) -> Value {
    let Value::Object(mut row) = row else {
        return row;
    };
    let email = row.remove("email");
    let salary = row.remove("monthlySalary");
    if let Some(email) = email.filter(|_| can_read_field(actor, Field::Contact, for_export)) {
        row.insert("email".to_owned(), email);
    }
    if let Some(salary) = salary.filter(|_| can_read_field(actor, Field::Salary, for_export)) {
        row.insert("monthlySalary".to_owned(), salary);
    }
    Value::Object(row)
}

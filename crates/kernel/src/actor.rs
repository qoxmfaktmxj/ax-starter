use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use uuid::Uuid;

/// 행 범위. TS `packages/core/authz.ts` `DataScope`와 같다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum DataScope {
    All,
    Org,
    #[serde(rename = "SELF")]
    SelfOnly,
    OrgTree,
    Custom,
    /// `app_users.data_scope`(제약 없는 varchar)의 위 다섯 밖 값. TS `approvalActor`는 원문을 그대로 넘기고
    /// 업무 코드는 `=== "ALL"` 같은 비교만 하므로, 어떤 알려진 범위와도 같지 않은 값으로 나타낸다.
    /// 요청 시점 `context::resolve`는 ALL/ORG/SELF 밖을 403으로 막아 세션 Actor에는 나오지 않는다.
    #[serde(other)]
    Unsupported,
}

// 업무 권한. 직렬화 이름은 TS `packages/core/authz.ts` `Permission`과 같다.
// OpenAPI 계약(/api/me)에 설명이 들어가지 않도록 문서 주석을 쓰지 않는다.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, ToSchema,
)]
pub enum Permission {
    #[serde(rename = "personnel.self")]
    PersonnelSelf,
    #[serde(rename = "personnel.manage")]
    PersonnelManage,
    #[serde(rename = "personnel.discipline")]
    PersonnelDiscipline,
    #[serde(rename = "personnel.contact")]
    PersonnelContact,
    #[serde(rename = "personnel.military")]
    PersonnelMilitary,
    #[serde(rename = "org.master.manage")]
    OrgMasterManage,
    #[serde(rename = "maintenance.manage")]
    MaintenanceManage,
    #[serde(rename = "retirement.manage")]
    RetirementManage,
    #[serde(rename = "subcontract.manage")]
    SubcontractManage,
    #[serde(rename = "projects.manage")]
    ProjectsManage,
    #[serde(rename = "performance.manage")]
    PerformanceManage,
    #[serde(rename = "performance.self")]
    PerformanceSelf,
    #[serde(rename = "recruiting.manage")]
    RecruitingManage,
    #[serde(rename = "hr.register.manage")]
    HrRegisterManage,
    #[serde(rename = "benefits.self")]
    BenefitsSelf,
    #[serde(rename = "benefits.manage")]
    BenefitsManage,
    #[serde(rename = "payroll.self")]
    PayrollSelf,
    #[serde(rename = "payroll.manage")]
    PayrollManage,
    #[serde(rename = "finance.manage")]
    FinanceManage,
    #[serde(rename = "sales.manage")]
    SalesManage,
    #[serde(rename = "manufacturing.manage")]
    ManufacturingManage,
    #[serde(rename = "mes.execute")]
    MesExecute,
    #[serde(rename = "assets.manage")]
    AssetsManage,
    #[serde(rename = "leave.self")]
    LeaveSelf,
    #[serde(rename = "leave.manage")]
    LeaveManage,
    #[serde(rename = "training.manage")]
    TrainingManage,
    #[serde(rename = "training.self")]
    TrainingSelf,
    #[serde(rename = "attendance.self")]
    AttendanceSelf,
    #[serde(rename = "attendance.team")]
    AttendanceTeam,
    #[serde(rename = "chat.use")]
    ChatUse,
    #[serde(rename = "chat.retention.manage")]
    ChatRetentionManage,
    #[serde(rename = "mail.use")]
    MailUse,
    #[serde(rename = "emp.read")]
    EmpRead,
    #[serde(rename = "emp.create")]
    EmpCreate,
    #[serde(rename = "emp.update")]
    EmpUpdate,
    #[serde(rename = "emp.delete")]
    EmpDelete,
    #[serde(rename = "emp.export")]
    EmpExport,
    #[serde(rename = "file.upload")]
    FileUpload,
    #[serde(rename = "file.download")]
    FileDownload,
    #[serde(rename = "file.delete")]
    FileDelete,
    #[serde(rename = "audit.read")]
    AuditRead,
    #[serde(rename = "org.manage")]
    OrgManage,
    #[serde(rename = "education.draft")]
    EducationDraft,
    #[serde(rename = "education.submit")]
    EducationSubmit,
    #[serde(rename = "approval.policy.manage")]
    ApprovalPolicyManage,
    #[serde(rename = "purchase.request")]
    PurchaseRequest,
    #[serde(rename = "purchase.order.create")]
    PurchaseOrderCreate,
    #[serde(rename = "approval.decide")]
    ApprovalDecide,
}

/// 요청을 보낸 업무 계정. `correlation_id`는 요청마다 하나이며 감사와 오류 응답에 같은 값을 쓴다.
#[derive(Debug, Clone)]
pub struct Actor {
    pub actor_id: Uuid,
    pub user_id: String,
    pub session_id: String,
    pub role_code: String,
    pub data_scope: DataScope,
    pub org_id: Option<Uuid>,
    /// SELF 범위 판정용(`packages/server/employees/service.ts:42`).
    pub employee_id: Option<Uuid>,
    pub permissions: BTreeSet<Permission>,
    pub authz_version: i32,
    pub correlation_id: Uuid,
}

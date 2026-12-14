//! TS `packages/server/organization/service.ts:55-173` `getOrganizationOverview`.

use std::collections::BTreeSet;

use ax_auth::context::PASSWORD_ISSUER;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    db::{Tx, db_error},
    time::BUSINESS_TIME_ZONE,
    write::{self, RowLock},
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

// `packages/contracts/organization.ts`의 타입. 키 이름은 drizzle 필드 이름(camelCase)이다. OpenAPI 계약에
// 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEmployee {
    pub id: Uuid,
    pub employee_no: String,
    pub name: String,
    pub org_id: Uuid,
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryOrg {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub parent_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = OrganizationCorporation)]
pub struct CorporationRef {
    pub code: String,
    pub name: String,
}

// `OrganizationOverview["self"]`. 적용 중인 법인 배정이 없으면 `corporation` 키가 없다(TS는 값이 있을 때만 넣는다).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct OrganizationSelf {
    pub employee: Option<DirectoryEmployee>,
    pub organization: Option<DirectoryOrg>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    pub corporation: Option<CorporationRef>,
    pub manager: Option<DirectoryEmployee>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryAccount {
    pub id: Uuid,
    pub subject: String,
    // "password" 또는 "oidc".
    pub provider: String,
    pub org_id: Option<Uuid>,
    pub employee_id: Option<Uuid>,
    pub active: bool,
    pub row_version: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ManagedOrg {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    pub parent_id: Option<Uuid>,
    pub manager_employee_id: Option<Uuid>,
    pub row_version: i32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct OrganizationManagement {
    pub accounts: Vec<DirectoryAccount>,
    pub organizations: Vec<ManagedOrg>,
    pub employees: Vec<DirectoryEmployee>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct OrganizationOverview {
    #[serde(rename = "self")]
    pub own: OrganizationSelf,
    pub management: Option<OrganizationManagement>,
}

/// TS `getOrganizationOverview`의 `view`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverviewView {
    /// `"directory"`: 조직 관리 권한(org.manage, 전사 범위)이 있으면 관리 목록까지 준다.
    Directory,
    /// `"self"`: 본인 정보만 준다.
    SelfOnly,
}

fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("인사 정보를 조회할 권한이 없습니다")
}

/// service.ts:46-53 `isManager`. `session`은 요청 시점 Actor, `current`는 재조회한 계정이다.
fn is_manager(session: &Actor, current: &Actor) -> bool {
    session.permissions.contains(&Permission::OrgManage)
        && session.data_scope == DataScope::All
        && current.data_scope == DataScope::All
        && current.permissions.contains(&Permission::OrgManage)
}

/// TS `getOrganizationOverview`(service.ts:55). REPEATABLE READ 읽기 전용 트랜잭션에서 계정을 잠그지 않고
/// 다시 읽어 활성, 권한 버전, 요청 시점과 현재 역할의 emp.read를 본다. 어느 하나라도 아니면 403이다.
pub async fn overview(
    pool: &PgPool,
    actor: &Actor,
    view: OverviewView,
) -> Result<OrganizationOverview, ApiProblem> {
    let mut tx = pool.begin().await.map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::reload(&mut tx, actor, RowLock::Unlocked, policy)
        .await?
        .filter(|current| {
            current.authz_version == actor.authz_version
                && actor.permissions.contains(&Permission::EmpRead)
                && current.permissions.contains(&Permission::EmpRead)
        })
        .ok_or_else(forbidden)?;
    let own = own(&mut tx, &current).await?;
    let management = if view == OverviewView::Directory && is_manager(actor, &current) {
        Some(management(&mut tx).await?)
    } else {
        None
    };
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(OrganizationOverview { own, management })
}

/// service.ts:73-132. 계정에 사원과 조직이 모두 연결되어 있을 때만 채운다.
async fn own(tx: &mut Tx, current: &Actor) -> Result<OrganizationSelf, ApiProblem> {
    let mut own = OrganizationSelf::default();
    let (Some(employee_id), Some(org_id)) = (current.employee_id, current.org_id) else {
        return Ok(own);
    };
    let Some(profile) = sqlx::query_file!(
        "src/organization/sql/overview/profile.sql",
        employee_id,
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    else {
        return Ok(own);
    };
    let organization = DirectoryOrg {
        id: profile.org_id,
        code: profile.org_code,
        name: profile.org_name,
        parent_id: profile.org_parent_id,
    };
    own.corporation = sqlx::query_file_as!(
        CorporationRef,
        "src/organization/sql/overview/corporation.sql",
        organization.id,
        BUSINESS_TIME_ZONE
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if let Some(manager_id) = profile.manager_employee_id {
        own.manager = sqlx::query_file_as!(
            DirectoryEmployee,
            "src/organization/sql/overview/manager.sql",
            manager_id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    }
    own.employee = Some(DirectoryEmployee {
        id: profile.id,
        employee_no: profile.employee_no,
        name: profile.name,
        org_id: profile.org_id,
        status: profile.status,
    });
    own.organization = Some(organization);
    Ok(own)
}

/// service.ts:135-169.
async fn management(tx: &mut Tx) -> Result<OrganizationManagement, ApiProblem> {
    let accounts = sqlx::query_file_as!(
        DirectoryAccount,
        "src/organization/sql/overview/accounts.sql",
        PASSWORD_ISSUER
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let organizations = sqlx::query_file_as!(
        ManagedOrg,
        "src/organization/sql/overview/organizations.sql"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let employees = sqlx::query_file_as!(
        DirectoryEmployee,
        "src/organization/sql/overview/employees.sql"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(OrganizationManagement {
        accounts,
        organizations,
        employees,
    })
}

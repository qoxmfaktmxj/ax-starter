//! TS `packages/server/home/workspace.ts` `workspaceHome`, `packages/server/organization/my-profile.ts`
//! `myProfile`.

use ax_approval::{
    approvals::{self, ApprovalBox, ApprovalPageSize},
    education::{self, EducationDraftSummary},
};
use ax_auth::{
    accounts::{self, HomeMode},
    policy::{self, Field},
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
};
use ax_org::organization::{self, OrganizationSelf, OverviewView};
use axum::http::StatusCode;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

// 홈 화면 데이터(packages/contracts/home.ts `WorkspaceHome`). OpenAPI 계약에 설명이 들어가지 않도록
// 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkspaceHome {
    initial_mode: HomeMode,
    // TS `[...ctx.permissions]`와 같은 순서.
    permissions: Vec<Permission>,
    #[schema(schema_with = crate::me::data_scope)]
    data_scope: DataScope,
    salary_read: bool,
    latest_draft: Option<EducationDraftSummary>,
    failed: Failed,
    pending_approvals: Vec<PendingApproval>,
    organization: OrganizationSelf,
}

#[derive(Serialize, ToSchema)]
#[schema(as = HomeFailedSections)]
struct Failed {
    education: bool,
    organization: bool,
    approvals: bool,
}

#[derive(Serialize, ToSchema)]
#[schema(as = HomePendingApproval)]
struct PendingApproval {
    id: Uuid,
    receipt: String,
    title: String,
}

// 내 정보 화면 데이터(packages/contracts/my-profile.ts `MyProfile`).
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MyProfile {
    permissions: Vec<Permission>,
    #[schema(schema_with = crate::me::data_scope)]
    data_scope: DataScope,
    salary_read: bool,
    profile: Option<ProfileSummary>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = MyProfileSummary)]
struct ProfileSummary {
    employee_no: String,
    name: String,
    status: String,
    organization: Option<String>,
    corporation: Option<String>,
    manager: Option<String>,
}

/// home/workspace.ts:8-19 `readSection`. 401/403은 그대로 던지고, 그 밖의 오류는 그 영역만
/// 실패(`data = null`, `failed = true`)로 바꾼다. 권한이 없어 부르지 않은 영역은 `Ok(None)`이다.
fn read_section<T>(read: Result<Option<T>, ApiProblem>) -> Result<(Option<T>, bool), ApiProblem> {
    match read {
        Ok(data) => Ok((data, false)),
        Err(problem)
            if matches!(
                problem.status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ) =>
        {
            Err(problem)
        }
        Err(_) => Ok((None, true)),
    }
}

/// TS `workspaceHome(ctx, includeApprovals)`(home/workspace.ts:21). TS는 네 조회를 `Promise.all`로 함께 돌리고 먼저
/// 실패한 401/403을 던진다. 여기서는 TS 배열 순서(화면 방식, 교육, 조직, 결재)대로 차례로 부른다.
/// `include_approvals`가 false(시스템 홈)면 TS처럼 결재 목록을 아예 부르지 않는다.
pub(super) async fn workspace_home(
    pool: &PgPool,
    actor: &Actor,
    include_approvals: bool,
) -> Result<WorkspaceHome, ApiProblem> {
    let can = |permission| policy::can(actor, permission);
    let initial_mode = accounts::home_mode(pool, actor).await?;
    let (latest_draft, education_failed) = read_section(if can(Permission::EducationDraft) {
        education::latest_draft(pool, actor).await
    } else {
        Ok(None)
    })?;
    let (directory, organization_failed) = read_section(if can(Permission::EmpRead) {
        organization::overview(pool, actor, OverviewView::SelfOnly)
            .await
            .map(Some)
    } else {
        Ok(None)
    })?;
    let (approvals, approvals_failed) =
        read_section(if include_approvals && can(Permission::ApprovalDecide) {
            approvals::list(
                pool,
                actor,
                ApprovalBox::Pending,
                1,
                ApprovalPageSize::Three,
            )
            .await
            .map(Some)
        } else {
            Ok(None)
        })?;
    Ok(WorkspaceHome {
        initial_mode,
        permissions: policy::ordered_permissions(&actor.role_code),
        data_scope: actor.data_scope,
        salary_read: policy::can_read_field(actor, Field::Salary, false),
        latest_draft,
        failed: Failed {
            education: education_failed,
            organization: organization_failed,
            approvals: approvals_failed,
        },
        pending_approvals: approvals
            .map(|page| {
                page.rows
                    .into_iter()
                    .map(|row| PendingApproval {
                        id: row.id,
                        receipt: row.receipt,
                        title: row.title,
                    })
                    .collect()
            })
            .unwrap_or_default(),
        organization: directory.map(|overview| overview.own).unwrap_or_default(),
    })
}

/// TS `myProfile`(organization/my-profile.ts). emp.read가 없으면 조직 개요를 부르지 않고 `profile: null`이다.
pub(super) async fn my_profile(pool: &PgPool, actor: &Actor) -> Result<MyProfile, ApiProblem> {
    let mut view = MyProfile {
        permissions: policy::ordered_permissions(&actor.role_code),
        data_scope: actor.data_scope,
        salary_read: policy::can_read_field(actor, Field::Salary, false),
        profile: None,
    };
    if !policy::can(actor, Permission::EmpRead) {
        return Ok(view);
    }
    let own = organization::overview(pool, actor, OverviewView::SelfOnly)
        .await?
        .own;
    view.profile = own.employee.map(|employee| ProfileSummary {
        employee_no: employee.employee_no,
        name: employee.name,
        status: employee.status,
        organization: own.organization.map(|org| org.name),
        corporation: own.corporation.map(|corporation| corporation.name),
        manager: own.manager.map(|manager| manager.name),
    });
    Ok(view)
}

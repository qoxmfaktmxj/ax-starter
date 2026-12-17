//! 결재선의 관리자는 신청자 조직에서 찾고 결재 계정은 신청자와 같은 issuer로 한정한다.
use std::collections::HashSet;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    validate::parse_id,
};
use serde::Serialize;
use serde_json::json;
use uuid::Uuid;

use super::dto::{PolicyKind, PolicySource, PolicyStep};

// 이 두 구조체의 선언 순서는 교육 및 구매의 검토 토큰에 사용된다.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Assignee {
    pub label: String,
    pub employee_id: Uuid,
    pub account_id: Uuid,
    pub name: String,
    pub required_org_id: Option<Uuid>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicantIdentity {
    pub owner_id: Uuid,
    pub employee_id: Uuid,
    pub org_id: Uuid,
    pub applicant: String,
    pub organization: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedPolicy {
    pub line: Vec<Assignee>,
    pub identity: ApplicantIdentity,
    pub policy_version_id: Uuid,
}

pub(super) async fn load_steps(tx: &mut Tx, version: Uuid) -> Result<Vec<PolicyStep>, ApiProblem> {
    let rows = sqlx::query!(
        "SELECT source,label,employee_id FROM approval_policy_steps WHERE version_id=$1 ORDER BY ordinal", version
    ).fetch_all(&mut **tx).await.map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|row| {
            PolicyStep::parse(&json!({
                "source":row.source,"label":row.label,"employeeId":row.employee_id
            }))
        })
        .collect()
}

async fn assignee(
    tx: &mut Tx,
    issuer: &str,
    employee_id: Uuid,
    label: &str,
    required_org_id: Option<Uuid>,
) -> Result<Assignee, ApiProblem> {
    let employee = sqlx::query!(
        "SELECT org_id,name FROM employees WHERE id=$1 AND status='ACTIVE' AND deleted_at IS NULL FOR SHARE",
        employee_id
    ).fetch_optional(&mut **tx).await.map_err(|e|db_error(&e))?
     .filter(|e|required_org_id.is_none_or(|org| org==e.org_id))
     .ok_or_else(|| ApiProblem::invalid(&format!("{label}의 재직 상태와 소속을 확인하세요.")))?;
    let accounts = sqlx::query!(
        "SELECT id,org_id,role_code FROM app_users WHERE issuer=$1 AND employee_id=$2 AND active=1 ORDER BY id FOR SHARE",
        issuer,employee_id
    ).fetch_all(&mut **tx).await.map_err(|e|db_error(&e))?;
    match accounts.as_slice() {
        [account]
            if account.org_id == Some(employee.org_id)
                && crate::policy(&account.role_code).contains(&Permission::ApprovalDecide) =>
        {
            Ok(Assignee {
                label: label.to_owned(),
                employee_id,
                account_id: account.id,
                name: employee.name,
                required_org_id,
            })
        }
        _ => Err(ApiProblem::invalid(&format!(
            "{label}의 결재 가능 계정을 확인하세요."
        ))),
    }
}

pub(super) async fn resolve_steps(
    tx: &mut Tx,
    owner_id: Uuid,
    current: Option<&Actor>,
    steps: &[PolicyStep],
) -> Result<(Vec<Assignee>, ApplicantIdentity), ApiProblem> {
    // 미리보기는 관리자가 고른 계정, 상신은 재인가한 사용자 계정의 issuer를 사용한다.
    let actor = sqlx::query!(
        "SELECT issuer,active,employee_id,org_id,authz_version FROM app_users WHERE id=$1",
        owner_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::invalid("신청 계정을 확인하세요."))?;
    if current.is_some_and(|c| {
        c.authz_version != actor.authz_version
            || c.org_id != actor.org_id
            || c.employee_id != actor.employee_id
            || actor.active == 0
    }) {
        return Err(ApiProblem::forbidden("현재 업무 권한을 확인하세요."));
    }
    let (Some(org_id), Some(employee_id), true) =
        (actor.org_id, actor.employee_id, actor.active != 0)
    else {
        return Err(ApiProblem::invalid(
            "신청자의 사원과 조직 연결을 확인하세요.",
        ));
    };
    let org = sqlx::query!(
        "SELECT name,manager_employee_id FROM organizations WHERE id=$1 FOR SHARE",
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let applicant = sqlx::query_scalar!(
        "SELECT name FROM employees WHERE id=$1 AND org_id=$2 AND status='ACTIVE' AND deleted_at IS NULL FOR SHARE",
        employee_id, org_id
    ).fetch_optional(&mut **tx).await.map_err(|e|db_error(&e))?
        .ok_or_else(||ApiProblem::invalid("신청자의 재직 상태와 소속을 확인하세요."))?;
    let org = org
        .filter(|_| !steps.is_empty())
        .ok_or_else(|| ApiProblem::invalid("결재선 설정이 필요합니다."))?;
    let mut used = HashSet::from([employee_id.to_string()]);
    let mut line = Vec::new();
    for step in steps {
        let (id, required_org) = match step.source {
            PolicySource::OrgManagerOfApplicant => (
                org.manager_employee_id.map(|id| id.to_string()),
                Some(org_id),
            ),
            PolicySource::NamedEmployee => (step.employee_id.clone(), None),
        };
        let id = id.ok_or_else(|| {
            ApiProblem::invalid(&format!("{} 담당자가 지정되지 않았습니다.", step.label))
        })?;
        let assignee_id = parse_id(&id)?;
        if !used.insert(id) {
            return Err(ApiProblem::invalid(
                "신청자와 단계별 결재자는 서로 다른 사원이어야 합니다.",
            ));
        }
        line.push(assignee(tx, &actor.issuer, assignee_id, &step.label, required_org).await?);
    }
    Ok((
        line,
        ApplicantIdentity {
            owner_id,
            employee_id,
            org_id,
            applicant,
            organization: org.name,
        },
    ))
}

pub async fn resolve_policy(
    tx: &mut Tx,
    current: &Actor,
    kind: PolicyKind,
) -> Result<ResolvedPolicy, ApiProblem> {
    let policy_version_id = sqlx::query_scalar!(
        "SELECT version_id FROM approval_policies WHERE kind=$1 FOR SHARE",
        kind.as_str()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .flatten()
    .ok_or_else(|| ApiProblem::invalid("적용된 결재선이 없습니다. 관리자에게 문의하세요."))?;
    let steps = load_steps(tx, policy_version_id).await?;
    let (line, identity) = resolve_steps(tx, current.actor_id, Some(current), &steps).await?;
    Ok(ResolvedPolicy {
        line,
        identity,
        policy_version_id,
    })
}

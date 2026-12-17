//! 결재함과 같은 소유자, 결재자 자격으로 상세와 변경의 접근 범위를 결정한다.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{Tx, db_error},
    write,
};
use uuid::Uuid;

use super::list::{eligible_employee, owned_kinds};

pub(super) fn not_found() -> ApiProblem {
    ApiProblem::not_found("신청서를 찾을 수 없습니다.")
}

pub(super) struct Header {
    pub id: Uuid,
    pub owner_id: Uuid,
    pub kind: String,
    pub title: String,
    pub applicant: String,
    pub organization: String,
    pub status: String,
    pub receipt: i64,
    pub row_version: i32,
    pub submitted_ms: i64,
    pub closed_ms: Option<i64>,
    pub policy_version: Option<i32>,
}

pub(super) struct Step {
    pub ordinal: i32,
    pub label: String,
    pub name: String,
    pub status: String,
    pub reason: Option<String>,
    pub acted_ms: Option<i64>,
    account_id: Uuid,
    employee_id: Uuid,
    required_org_id: Option<Uuid>,
    acted_by: Option<Uuid>,
}

pub(super) struct Access {
    pub header: Header,
    pub line: Vec<Step>,
    pub owner: bool,
    pub assigned: Option<usize>,
}

impl Access {
    pub fn pending(&self) -> Option<&Step> {
        self.assigned
            .map(|index| &self.line[index])
            .filter(|step| step.status == "PENDING")
    }
}

pub(super) async fn access(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    id: Uuid,
    writing: bool,
) -> Result<Access, ApiProblem> {
    if writing {
        sqlx::query_scalar!(
            "SELECT id FROM approval_requests WHERE id=$1 FOR UPDATE",
            id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(not_found)?;
    }
    let header = sqlx::query_as!(
        Header,
        r#"SELECT r.id, r.owner_id, r.kind, r.title, r.applicant, r.organization,
            r.status::text AS "status!", r.receipt, r.row_version,
            floor(extract(epoch FROM r.submitted_at)*1000)::int8 AS "submitted_ms!",
            floor(extract(epoch FROM r.closed_at)*1000)::int8 AS "closed_ms?",
            v.version AS "policy_version?"
        FROM approval_requests r
        LEFT JOIN approval_policy_versions v ON v.id=r.policy_version_id
        WHERE r.id=$1"#,
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    let line = sqlx::query_as!(
        Step,
        r#"SELECT ordinal,label,name,status::text AS "status!",reason,
            floor(extract(epoch FROM acted_at)*1000)::int8 AS "acted_ms?",
            account_id, employee_id, required_org_id, acted_by
        FROM approval_steps WHERE request_id=$1 ORDER BY ordinal"#,
        id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let owner =
        header.owner_id == actor.actor_id && owned_kinds(session, actor).contains(&header.kind);
    let mut assigned = None;
    if write::has(session, actor, Permission::ApprovalDecide)
        && let Some(employee) = eligible_employee(tx, actor, writing).await?
    {
        // 같은 계정이 여러 단계에 있으면 이미 처리한 단계보다 현재 대기 단계를 우선한다.
        for (i, step) in line.iter().enumerate() {
            if step.account_id != actor.actor_id
                || step.employee_id != employee.id
                || step.required_org_id.is_some_and(|id| id != employee.org_id)
            {
                continue;
            }
            if step.status == "PENDING" {
                assigned = Some(i);
                break;
            }
            if step.acted_by == Some(actor.actor_id) && assigned.is_none() {
                assigned = Some(i);
            }
        }
    }
    if !owner && assigned.is_none() {
        return Err(not_found());
    }
    Ok(Access {
        header,
        line,
        owner,
        assigned,
    })
}

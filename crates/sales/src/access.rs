//! `packages/server/sales/service.ts`의 `permittedOrg`와 조회 화면의 조직 선택.
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    db::{Tx, db_error},
};
use serde::Serialize;
use utoipa::ToSchema;
use uuid::Uuid;

fn org_level(scope: DataScope) -> bool {
    matches!(scope, DataScope::All | DataScope::Org)
}

fn same(id: Option<Uuid>, raw: &str) -> bool {
    id.map(|id| id.to_string()).as_deref() == Some(raw)
}

/// service.ts:69-83. 조직 ID는 요청 원문 문자열로 비교한다(대문자 UUID는 다른 조직).
pub(crate) fn permitted_org(session: &Actor, current: &Actor, org_id: &str) -> bool {
    (session.data_scope == DataScope::All && current.data_scope == DataScope::All)
        || (org_level(session.data_scope)
            && org_level(current.data_scope)
            && same(session.org_id, org_id)
            && same(current.org_id, org_id))
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct SalesOrganization {
    pub id: Uuid,
    pub name: String,
}

/// 조회 화면 공통: 요청 조직 확인, 허용 조직 목록, 선택 조직.
pub(crate) struct Selection {
    pub org_id: Option<String>,
    pub organizations: Vec<SalesOrganization>,
}

pub(crate) async fn select_org(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    requested: Option<&str>,
    missing: fn() -> ApiProblem,
) -> Result<Selection, ApiProblem> {
    if requested.is_some_and(|id| !permitted_org(session, current, id)) {
        return Err(missing());
    }
    let all = session.data_scope == DataScope::All && current.data_scope == DataScope::All;
    let scoped = current
        .org_id
        .filter(|id| permitted_org(session, current, &id.to_string()));
    if !all && scoped.is_none() {
        return Err(ApiProblem::forbidden(
            "판매 업무를 처리할 조직 권한이 필요합니다.",
        ));
    }
    let only = if all { None } else { scoped };
    let organizations = sqlx::query_as!(
        SalesOrganization,
        "SELECT id,name FROM organizations WHERE $1::uuid IS NULL OR id=$1 ORDER BY code",
        only
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org_id = requested
        .map(str::to_owned)
        .or_else(|| scoped.map(|id| id.to_string()))
        .or_else(|| organizations.first().map(|o| o.id.to_string()));
    if let Some(id) = &org_id
        && !organizations.iter().any(|o| o.id.to_string() == *id)
    {
        return Err(missing());
    }
    Ok(Selection {
        org_id,
        organizations,
    })
}

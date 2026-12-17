//! 설비, 계획, 작업과 이력을 한 스냅샷에서 읽는다.
use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    time::js_iso_string,
    write,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::service::{forbidden, scope};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MaintenanceWorkspace {
    #[schema(required)]
    org_id: Option<Uuid>,
    organizations: Vec<MaintenanceOrganization>,
    assets: Vec<MaintenanceOption>,
    assignees: Vec<MaintenanceOption>,
    equipment: Vec<MaintenanceEquipment>,
    plans: Vec<MaintenancePlan>,
    tickets: Vec<MaintenanceTicket>,
    logs: Vec<MaintenanceLog>,
}

#[derive(Serialize, ToSchema)]
struct MaintenanceOrganization {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
struct MaintenanceOption {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MaintenanceEquipment {
    id: Uuid,
    code: String,
    name: String,
    location: String,
    #[schema(required)]
    asset_id: Option<Uuid>,
    #[schema(required)]
    asset_code: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MaintenancePlan {
    id: Uuid,
    code: String,
    equipment_id: Uuid,
    title: String,
    #[schema(format = Date)]
    due_date: String,
    interval_days: i32,
    scheduled: bool,
}

// 원본은 tickets 전체 열을 보내므로 orgId, planId도 응답에 남긴다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MaintenanceTicket {
    id: Uuid,
    org_id: Uuid,
    code: String,
    equipment_id: Uuid,
    #[schema(required)]
    plan_id: Option<Uuid>,
    #[schema(required,format = Date)]
    due_date: Option<String>,
    #[schema(pattern = "^(INTERNAL|CUSTOMER|PREVENTIVE)$")]
    source: String,
    requester: String,
    title: String,
    description: String,
    #[schema(pattern = "^(OPEN|ASSIGNED|IN_PROGRESS|CLOSED)$")]
    status: String,
    #[schema(required)]
    assignee_id: Option<Uuid>,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct MaintenanceLog {
    id: Uuid,
    ticket_id: Uuid,
    #[schema(pattern = "^(equipment|plan|schedule|request|assign|start|log|close)$")]
    event: String,
    note: String,
    minutes: i32,
    #[schema(format = DateTime)]
    created_at: String,
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    selection: Option<&str>,
) -> Result<MaintenanceWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let current = write::approval_actor(&mut tx, session, permissions_for_role).await?;
    let all = scope(session, &current)?;
    let organizations = sqlx::query_as!(
        MaintenanceOrganization,
        "SELECT id,name FROM organizations WHERE $1::boolean OR id=$2 ORDER BY name",
        all,
        current.org_id
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let org_id = if let Some(requested) = selection {
        Some(
            organizations
                .iter()
                .find(|o| o.id.to_string() == requested)
                .ok_or_else(forbidden)?
                .id,
        )
    } else {
        organizations
            .iter()
            .find(|o| Some(o.id) == current.org_id)
            .or_else(|| organizations.first())
            .map(|o| o.id)
    };
    let mut view = MaintenanceWorkspace {
        org_id,
        organizations,
        assets: vec![],
        assignees: vec![],
        equipment: vec![],
        plans: vec![],
        tickets: vec![],
        logs: vec![],
    };
    let Some(org) = org_id else {
        tx.commit().await.map_err(|e| db_error(&e))?;
        return Ok(view);
    };
    if all {
        view.assets = sqlx::query_as!(
            MaintenanceOption,
            "SELECT a.id,a.code,a.name FROM fixed_assets a
             LEFT JOIN maintenance_equipment e ON e.asset_id=a.id
             LEFT JOIN asset_disposals d ON d.asset_id=a.id
             WHERE e.id IS NULL AND d.asset_id IS NULL ORDER BY a.code"
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    view.assignees = sqlx::query_as!(
        MaintenanceOption,
        "SELECT id,employee_no AS code,name FROM employees
         WHERE org_id=$1 AND status='ACTIVE' AND deleted_at IS NULL ORDER BY employee_no",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    view.equipment = sqlx::query_as!(
        MaintenanceEquipment,
        r#"SELECT e.id,e.code,e.name,e.location,e.asset_id,a.code AS "asset_code?"
           FROM maintenance_equipment e LEFT JOIN fixed_assets a ON a.id=e.asset_id
           WHERE e.org_id=$1 ORDER BY e.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    view.plans = sqlx::query_as!(
        MaintenancePlan,
        r#"SELECT p.id,p.code,p.equipment_id,p.title,p.due_date::text AS "due_date!",p.interval_days,
                  EXISTS(SELECT 1 FROM maintenance_tickets t WHERE t.plan_id=p.id AND t.due_date=p.due_date) AS "scheduled!"
           FROM maintenance_plans p WHERE p.org_id=$1 ORDER BY p.due_date,p.code"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    view.tickets = sqlx::query_as!(
        MaintenanceTicket,
        "SELECT id,org_id,code,equipment_id,plan_id,due_date::text AS due_date,source,requester,title,
                description,status,assignee_id,row_version
         FROM maintenance_tickets WHERE org_id=$1 ORDER BY id DESC",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let logs = sqlx::query!(
        r#"SELECT l.id,l.ticket_id,l.event,l.note,l.minutes,
                  floor(extract(epoch FROM l.created_at)*1000)::bigint AS "created_ms!"
           FROM maintenance_logs l JOIN maintenance_tickets t ON t.id=l.ticket_id
           WHERE t.org_id=$1 ORDER BY l.created_at DESC,l.id DESC"#,
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    for row in logs {
        view.logs.push(MaintenanceLog {
            id: row.id,
            ticket_id: row.ticket_id,
            event: row.event,
            note: row.note,
            minutes: row.minutes,
            created_at: js_iso_string(row.created_ms).ok_or_else(ApiProblem::internal)?,
        });
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(view)
}

use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    db::{self, Tx, db_error},
    time::{business_date, iso_date, server_time},
    validate::parse_id,
    write,
};
use ax_rules::leave_accrual::{AccrualResult, Kind, Month, calculate};
use serde::Serialize;
use sqlx::{PgPool, types::Json};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    super::{
        LeavePolicy,
        accrual_ledger::{LeaveAccrualLedgerEntry, read_statutory_ledger},
    },
    credits::ManualGrant,
    dto::Query,
    evidence::{AttendanceSource, Source, reconcile_attendance},
    service::{Employee, Snapshot, assessment, can_manage, denied, person},
};

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct LeaveAccrualWorkspace {
    #[schema(format = Date)]
    today: String,
    can_manage: bool,
    #[schema(required = true)]
    employee: Option<Employee>,
    policies: Vec<LeavePolicy>,
    ledger: Vec<LeaveAccrualLedgerEntry>,
    #[schema(required = true)]
    preview: Option<LeaveAccrualPreview>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct LeaveAccrualPreview {
    version: String,
    result: AccrualResult,
    months: Vec<Month>,
    requires_hr_attendance: bool,
    manual_grants: Vec<ManualGrant>,
    #[schema(required = true)]
    existing_entitlement_id: Option<Uuid>,
    #[schema(required = true)]
    review: Option<LeaveAccrualReview>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct LeaveAccrualReview {
    id: Uuid,
    version: String,
    result: AccrualResult,
    manual_offset_minutes: i32,
    manual_transferred_minutes: i32,
    can_apply: bool,
    attendance_sources: Vec<AttendanceSource>,
    note: String,
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Query,
) -> Result<LeaveAccrualWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, crate::policy).await?;
    let manage = can_manage(session, &actor);
    let today = business_date(server_time(&mut tx).await?);
    let (policies, employee) = if !query.manage {
        if !write::has(session, &actor, Permission::LeaveSelf) {
            return Err(denied());
        }
        let id = actor.employee_id.ok_or_else(denied)?;
        let org = actor.org_id.ok_or_else(denied)?;
        (vec![], Some(person(&mut tx, id, Some(org), false).await?))
    } else {
        if !manage {
            return Err(denied());
        }
        let policies = sqlx::query_as!(
            LeavePolicy,
            "SELECT id,year,code,name,unit FROM leave_policies ORDER BY year DESC,code"
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let employee = if let Some(id) = &query.employee_id {
            Some(person(&mut tx, parse_id(id)?, None, false).await?)
        } else {
            None
        };
        (policies, employee)
    };
    let ledger = if let Some(target) = &employee {
        read_statutory_ledger(&mut tx, target.id, today).await?
    } else {
        vec![]
    };
    let preview = match (
        query.manage,
        &employee,
        query.policy_id,
        query.kind,
        query.cycle,
    ) {
        (true, Some(target), Some(id), Some(kind), Some(cycle)) => {
            Some(preview(&mut tx, target, parse_id(&id)?, kind, cycle).await?)
        }
        _ => None,
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(LeaveAccrualWorkspace {
        today: iso_date(today),
        can_manage: manage,
        employee,
        policies,
        ledger,
        preview,
    })
}

async fn preview(
    tx: &mut Tx,
    employee: &Employee,
    policy_id: Uuid,
    kind: Kind,
    cycle: i32,
) -> Result<LeaveAccrualPreview, ApiProblem> {
    let source = assessment(tx, employee, policy_id, kind, cycle).await?;
    let latest = sqlx::query!(
        r#"SELECT id,version,snapshot AS "snapshot: Json<Snapshot>" FROM leave_accrual_reviews
           WHERE employee_id=$1 AND policy_id=$2 AND snapshot->>'kind'=$3 AND snapshot->>'cycle'=$4
           ORDER BY reviewed_at DESC,id DESC LIMIT 1"#,
        employee.id,
        policy_id,
        kind.as_str(),
        cycle.to_string()
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (months, sources) = reconcile_attendance(&source.recorded_months, None)?;
    let review = latest.map(|row| {
        let snapshot = row.snapshot.0;
        let can_apply =
            source.existing.is_none() && source.version == row.version && snapshot.eligible();
        LeaveAccrualReview {
            id: row.id,
            version: row.version,
            result: snapshot.result,
            manual_offset_minutes: snapshot.manual_offset_minutes,
            manual_transferred_minutes: snapshot
                .manual_transfers
                .iter()
                .map(|m| m.transferred_minutes)
                .sum(),
            can_apply,
            attendance_sources: snapshot.attendance_sources,
            note: snapshot.evidence.note,
        }
    });
    Ok(LeaveAccrualPreview {
        version: source.version,
        result: calculate(&source.input),
        months,
        requires_hr_attendance: sources.iter().any(|s| s.source == Source::Unconfirmed),
        manual_grants: source.manual_grants,
        existing_entitlement_id: source.existing,
        review,
    })
}

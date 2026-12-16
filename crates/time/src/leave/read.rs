//! 휴가 조회. TS `packages/server/leave/service.ts`의 getLeaveOverview.

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    rules::like_contains,
    time::{Clock, business_date, iso_date},
    validate::parse_id,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    LeaveBalance, LeavePolicy,
    dto::LeaveQuery,
    read_balance,
    service::{Access, authorize, denied},
};

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveOverview {
    pub year: i32,
    #[schema(format = Date)]
    pub today: String,
    pub policies: Vec<LeavePolicy>,
    pub balances: Vec<LeaveBalance>,
    pub carry_options: Vec<LeaveCarryOption>,
    pub carry_history: Vec<LeaveCarryRecord>,
    pub employees: Vec<LeaveEmployee>,
    pub can_manage: bool,
    pub can_request: bool,
    pub can_create_policy: bool,
    pub entries: Vec<LeaveEntry>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveEmployee {
    pub id: Uuid,
    pub name: String,
    pub employee_no: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveCarryOption {
    pub source_policy: LeavePolicy,
    pub target_policy: LeavePolicy,
    pub source: LeaveBalance,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveCarryRecord {
    pub id: Uuid,
    pub code: String,
    pub source_year: i32,
    pub target_year: i32,
    pub minutes: i32,
    pub limit_minutes: i32,
    #[schema(format = Date)]
    pub valid_through: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveEntry {
    pub id: Uuid,
    pub row_version: i32,
    pub employee_id: Uuid,
    pub employee_name: String,
    pub policy_id: Uuid,
    #[schema(format = Date)]
    pub date: String,
    pub start: String,
    pub end: String,
    pub start_day_offset: i16,
    pub end_day_offset: i16,
    pub minutes: i32,
    pub carry_minutes: i32,
    #[schema(pattern = "^(PENDING|APPROVED|REJECTED|CANCELLED)$")]
    pub status: String,
    pub reason: String,
    pub can_decide: bool,
    pub can_cancel: bool,
}

async fn policies_for_year(tx: &mut Tx, year: i32) -> Result<Vec<LeavePolicy>, ApiProblem> {
    sqlx::query_as!(
        LeavePolicy,
        "SELECT id, year, code, name, unit FROM leave_policies WHERE year = $1 ORDER BY code",
        year
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

#[derive(Clone, Copy)]
struct Target {
    id: Uuid,
    retired: bool,
}

async fn target(
    tx: &mut Tx,
    employee_id: Uuid,
    org_id: Option<Uuid>,
) -> Result<Option<Target>, ApiProblem> {
    sqlx::query_as!(
        Target,
        r#"SELECT id, retired_on IS NOT NULL AS "retired!" FROM employees
           WHERE id = $1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR org_id = $2)"#,
        employee_id,
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

async fn history(
    tx: &mut Tx,
    employee_id: Uuid,
    policies: &[LeavePolicy],
) -> Result<Vec<LeaveCarryRecord>, ApiProblem> {
    if policies.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = policies.iter().map(|p| p.id).collect();
    let transfers = sqlx::query!(
        "SELECT id, source_policy_id, target_policy_id, minutes, limit_minutes, valid_through
         FROM leave_carryovers WHERE employee_id = $1
           AND (source_policy_id = ANY($2) OR target_policy_id = ANY($2))
         ORDER BY executed_at DESC, id DESC",
        employee_id,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(transfers
        .into_iter()
        .filter_map(|row| {
            let source = policies.iter().find(|p| p.id == row.source_policy_id);
            let target = policies.iter().find(|p| p.id == row.target_policy_id);
            let policy = source.or(target)?;
            Some(LeaveCarryRecord {
                id: row.id,
                code: policy.code.clone(),
                source_year: if source.is_some() {
                    policy.year
                } else {
                    policy.year - 1
                },
                target_year: if target.is_some() {
                    policy.year
                } else {
                    policy.year + 1
                },
                minutes: row.minutes,
                limit_minutes: row.limit_minutes,
                valid_through: iso_date(row.valid_through),
            })
        })
        .collect())
}

// 자기 조회는 사원 ID로 제한한다. 부서 관리자는 신청 당시 소속과 현재 소속이 모두 일치해야 한다.
async fn entries(
    tx: &mut Tx,
    actor: &Actor,
    year: i32,
    manage: bool,
    employee_id: Option<Uuid>,
    org_id: Option<Uuid>,
) -> Result<Vec<LeaveEntry>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT r.id, r.row_version, r.employee_id, e.name AS employee_name, r.policy_id,
                  r.leave_date, r."start", r."end", r.start_day_offset, r.end_day_offset,
                  r.minutes, r.carry_minutes, r.status::text AS "status!", r.reason,
                  r.actor_id, r.org_id AS request_org_id, e.org_id AS current_org_id,
                  (EXISTS (
                     SELECT 1 FROM day_work_closures c
                     WHERE c.employee_id = r.employee_id AND c.month IN (
                       left(r.leave_date::text, 7), left((r.leave_date + r.end_day_offset)::text, 7)
                     )
                   ) OR EXISTS (
                     SELECT 1 FROM work_regime_settlements s
                     WHERE s.employee_id = r.employee_id AND s.starts_on <= r.leave_date
                       AND s.ends_on >= r.leave_date
                   )) AS "closed!"
           FROM leave_requests r JOIN employees e ON e.id = r.employee_id
           WHERE e.deleted_at IS NULL AND ($1::uuid IS NULL OR r.employee_id = $1)
             AND r.leave_date >= make_date($2, 1, 1) AND r.leave_date < make_date($2 + 1, 1, 1)
             AND ($3::uuid IS NULL OR (r.org_id = $3 AND e.org_id = $3))
           ORDER BY r.requested_at DESC, r.id DESC LIMIT 100"#,
        employee_id,
        year,
        org_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let own = Some(row.employee_id) == actor.employee_id;
            let can_decide = manage
                && !row.closed
                && row.status == "PENDING"
                && !own
                && row.actor_id != actor.actor_id
                && row.request_org_id == row.current_org_id;
            let can_cancel = !row.closed
                && matches!(row.status.as_str(), "PENDING" | "APPROVED")
                && (manage || own);
            LeaveEntry {
                id: row.id,
                row_version: row.row_version,
                employee_id: row.employee_id,
                employee_name: row.employee_name,
                policy_id: row.policy_id,
                date: iso_date(row.leave_date),
                start: row.start,
                end: row.end,
                start_day_offset: row.start_day_offset,
                end_day_offset: row.end_day_offset,
                minutes: row.minutes,
                carry_minutes: row.carry_minutes,
                status: row.status,
                reason: row.reason,
                can_decide,
                can_cancel,
            }
        })
        .collect())
}

pub async fn get_leave_overview(
    pool: &PgPool,
    session: &Actor,
    query: LeaveQuery,
    clock: Clock,
) -> Result<LeaveOverview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let Access {
        actor,
        can_self,
        can_manage,
        all,
    } = authorize(&mut tx, session, false).await?;
    let manage = query.manage || (!can_self && can_manage);
    if manage && !can_manage {
        return Err(denied());
    }
    let today = business_date(clock.now(&mut tx).await?);
    let year = query.year.unwrap_or(today.year());
    let policies = policies_for_year(&mut tx, year).await?;
    let org_id = if manage && !all {
        Some(actor.org_id.ok_or_else(denied)?)
    } else {
        None
    };
    let employees = if manage && !query.employee.is_empty() {
        sqlx::query_as!(
            LeaveEmployee,
            "SELECT id, name, employee_no FROM employees WHERE deleted_at IS NULL
             AND ($1::uuid IS NULL OR org_id = $1)
             AND (employee_no ILIKE $2 OR name ILIKE $2) ORDER BY employee_no LIMIT 50",
            org_id,
            like_contains(&query.employee)
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
    } else {
        Vec::new()
    };

    let own = match (can_self, actor.employee_id, actor.org_id) {
        (true, Some(id), Some(org)) => target(&mut tx, id, Some(org)).await?,
        _ => None,
    };
    let balance_target = if !manage {
        own
    } else if let Some(raw) = query.employee_id {
        Some(
            target(&mut tx, parse_id(&raw)?, org_id)
                .await?
                .ok_or_else(denied)?,
        )
    } else {
        None
    };
    let mut balances = Vec::new();
    let mut carry_history = Vec::new();
    let mut carry_options = Vec::new();
    if let Some(person) = balance_target {
        for policy in &policies {
            balances.push(read_balance(&mut tx, person.id, policy, today).await?);
        }
        carry_history = history(&mut tx, person.id, &policies).await?;
        if manage && all && !person.retired && year == today.year() {
            let prior = policies_for_year(&mut tx, year - 1).await?;
            for current in &policies {
                if let Some(previous) = prior.iter().find(|p| p.code == current.code) {
                    let source = read_balance(&mut tx, person.id, previous, today).await?;
                    carry_options.push(LeaveCarryOption {
                        source_policy: previous.clone(),
                        target_policy: current.clone(),
                        source,
                    });
                }
            }
        }
    }
    let entries = if manage || own.is_some() {
        entries(
            &mut tx,
            &actor,
            year,
            manage,
            balance_target.map(|p| p.id),
            org_id,
        )
        .await?
    } else {
        Vec::new()
    };
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(LeaveOverview {
        year,
        today: iso_date(today),
        policies,
        balances,
        carry_options,
        carry_history,
        employees,
        can_manage,
        can_request: own.is_some(),
        can_create_policy: can_manage && all,
        entries,
    })
}

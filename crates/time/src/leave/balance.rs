//! TS `leave/service.ts`의 readBalance. 모든 시간은 분 단위다.

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::iso_date,
};
use serde::Serialize;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

use super::accrual_ledger::{
    allocated_by_legacy_policy, get_statutory_lots, statutory_transfers_from_legacy,
};

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct LeavePolicy {
    pub id: Uuid,
    pub year: i32,
    pub code: String,
    pub name: String,
    pub unit: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveBalance {
    pub policy_id: Uuid,
    pub granted: i64,
    pub pending: i64,
    pub used: i64,
    pub available: i64,
    pub regular_available: i64,
    pub carried_in: i64,
    pub carried_out: i64,
    pub carry_expired: i64,
    pub carry_pending: i64,
    pub carry_used: i64,
    #[schema(format = Date, required = true)]
    pub carry_valid_through: Option<String>,
    pub statutory_available: i64,
    pub statutory_pending: i64,
    pub statutory_used: i64,
}

pub async fn read_balance(
    tx: &mut Tx,
    employee_id: Uuid,
    policy: &LeavePolicy,
    today: Date,
) -> Result<LeaveBalance, ApiProblem> {
    let policy_id = policy.id;
    let granted = sqlx::query_scalar!(
        r#"SELECT coalesce(sum(minutes),0) AS "granted!" FROM leave_grants
           WHERE employee_id=$1 AND policy_id=$2"#,
        employee_id,
        policy_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let usage = sqlx::query!(
        r#"SELECT coalesce(sum(minutes) FILTER (WHERE status='PENDING'),0) AS "pending!",
                  coalesce(sum(minutes) FILTER (WHERE status='APPROVED'),0) AS "used!",
                  coalesce(sum(carry_minutes) FILTER (WHERE status='PENDING'),0) AS "carry_pending!",
                  coalesce(sum(carry_minutes) FILTER (WHERE status='APPROVED'),0) AS "carry_used!"
           FROM leave_requests WHERE employee_id=$1 AND policy_id=$2 AND status IN ('PENDING','APPROVED')"#,
        employee_id, policy_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let transfers = sqlx::query!(
        "SELECT source_policy_id, target_policy_id, minutes, valid_through FROM leave_carryovers
         WHERE employee_id=$1 AND (source_policy_id=$2 OR target_policy_id=$2)",
        employee_id,
        policy_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let incoming = transfers.iter().find(|r| r.target_policy_id == policy_id);
    let carried_in = incoming.map_or(0, |r| i64::from(r.minutes));
    let carried_out = transfers
        .iter()
        .find(|r| r.source_policy_id == policy_id)
        .map_or(0, |r| i64::from(r.minutes));
    let unused = carried_in - usage.carry_pending - usage.carry_used;
    let carry_expired = if incoming.is_some_and(|r| today > r.valid_through) {
        unused
    } else {
        0
    };
    let allocated = allocated_by_legacy_policy(tx, employee_id, policy_id).await?;
    let transferred = statutory_transfers_from_legacy(tx, employee_id, policy_id).await?;
    let statutory_available = if policy.year == today.year() {
        get_statutory_lots(tx, employee_id, &policy.code, today, today)
            .await?
            .iter()
            .map(|r| r.available)
            .sum()
    } else {
        0
    };
    // 이월분과 법정 발생분에서 사용한 시간은 일반 부여분에서 다시 빼지 않는다.
    let regular_available = granted
        - transferred
        - carried_out
        - (usage.pending - usage.carry_pending - allocated.pending)
        - (usage.used - usage.carry_used - allocated.used);
    Ok(LeaveBalance {
        policy_id,
        granted,
        pending: usage.pending,
        used: usage.used,
        available: regular_available + unused - carry_expired + statutory_available,
        regular_available,
        carried_in,
        carried_out,
        carry_expired,
        carry_pending: usage.carry_pending,
        carry_used: usage.carry_used,
        carry_valid_through: incoming.map(|r| iso_date(r.valid_through)),
        statutory_available,
        statutory_pending: allocated.pending,
        statutory_used: allocated.used,
    })
}

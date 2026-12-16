//! 법정 휴가의 발생, 수동 부여분 전환, 사용 내역. TS `leave/accrual-ledger.ts`.

use std::collections::BTreeMap;

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::{iso_date, js_iso_string},
};
use ax_rules::attendance::unix_ms;
use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug)]
pub struct StatutoryLot {
    pub id: Uuid,
    pub valid_through: Date,
    pub available: i64,
}

/// 휴가일에 유효하고 처리일에 만료되지 않은 발생분을 만료가 빠른 순으로 읽는다.
pub async fn get_statutory_lots(
    tx: &mut Tx,
    employee_id: Uuid,
    policy_code: &str,
    leave_on: Date,
    today: Date,
) -> Result<Vec<StatutoryLot>, ApiProblem> {
    sqlx::query_as!(
        StatutoryLot,
        r#"SELECT e.id, e.valid_through,
                  greatest(0, e.minutes - e.manual_offset_minutes - coalesce(u.reserved,0)) AS "available!"
           FROM leave_statutory_entitlements e
           LEFT JOIN (
             SELECT a.entitlement_id, sum(a.minutes) AS reserved
             FROM leave_statutory_allocations a JOIN leave_requests r ON a.request_id=r.id
             WHERE r.employee_id=$1 AND r.status IN ('PENDING','APPROVED')
             GROUP BY a.entitlement_id
           ) u ON u.entitlement_id=e.id
           WHERE e.employee_id=$1 AND e.policy_code=$2
             AND e.valid_from <= $3 AND e.valid_through >= $3 AND e.valid_through >= $4
           ORDER BY e.valid_through, e.valid_from, e.id"#,
        employee_id, policy_code, leave_on, today
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub async fn statutory_transfers_from_legacy(
    tx: &mut Tx,
    employee_id: Uuid,
    policy_id: Uuid,
) -> Result<i64, ApiProblem> {
    sqlx::query_scalar!(
        r#"SELECT coalesce(sum(m.transferred_minutes),0) AS "transferred!"
        FROM leave_statutory_manual_matches m JOIN leave_grants g ON m.grant_id=g.id
        WHERE g.employee_id=$1 AND g.policy_id=$2"#,
        employee_id,
        policy_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub struct Allocated {
    pub pending: i64,
    pub used: i64,
}

pub async fn allocated_by_legacy_policy(
    tx: &mut Tx,
    employee_id: Uuid,
    policy_id: Uuid,
) -> Result<Allocated, ApiProblem> {
    sqlx::query_as!(
        Allocated,
        r#"SELECT coalesce(sum(a.minutes) FILTER (WHERE r.status='PENDING'),0) AS "pending!",
               coalesce(sum(a.minutes) FILTER (WHERE r.status='APPROVED'),0) AS "used!"
        FROM leave_statutory_allocations a JOIN leave_requests r ON r.id=a.request_id
        WHERE r.employee_id=$1 AND r.policy_id=$2 AND r.status IN ('PENDING','APPROVED')"#,
        employee_id,
        policy_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    result: ReviewResult,
    #[serde(default)]
    manual_transfers: Vec<Transfer>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReviewResult {
    days: Option<i64>,
    rule_version: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transfer {
    transferred_minutes: i64,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct LedgerRequest {
    pub id: Uuid,
    pub date: String,
    pub minutes: i32,
    pub status: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LeaveAccrualLedgerEntry {
    pub id: Uuid,
    pub kind: String,
    pub policy_code: String,
    pub period_start: String,
    pub period_end: String,
    pub valid_from: String,
    pub valid_through: String,
    #[schema(required = true)]
    pub days: Option<i64>,
    pub minutes: i32,
    pub manual_offset_minutes: i32,
    pub manual_transferred_minutes: i64,
    pub pending: i64,
    pub used: i64,
    pub available: i64,
    pub expired: i64,
    pub posted_at: String,
    pub rule_version: String,
    pub requests: Vec<LedgerRequest>,
}

pub async fn read_statutory_ledger(
    tx: &mut Tx,
    employee_id: Uuid,
    today: Date,
) -> Result<Vec<LeaveAccrualLedgerEntry>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT e.id,e.kind,e.policy_code,e.period_start,e.period_end,e.valid_from,e.valid_through,
                  e.minutes,e.manual_offset_minutes,e.posted_at,r.snapshot AS "snapshot: Json<Snapshot>"
           FROM leave_statutory_entitlements e JOIN leave_accrual_reviews r ON r.id=e.review_id
           WHERE e.employee_id=$1 ORDER BY e.valid_from DESC,e.id DESC"#,
        employee_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = rows.iter().map(|r| r.id).collect();
    let history = sqlx::query!(
        r#"SELECT a.entitlement_id,r.id,r.leave_date,a.minutes,r.status::text AS "status!"
           FROM leave_statutory_allocations a JOIN leave_requests r ON r.id=a.request_id
           WHERE a.entitlement_id=ANY($1) ORDER BY r.leave_date DESC,r.id DESC"#,
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut by_id: BTreeMap<Uuid, Vec<LedgerRequest>> = BTreeMap::new();
    for row in history {
        by_id
            .entry(row.entitlement_id)
            .or_default()
            .push(LedgerRequest {
                id: row.id,
                date: iso_date(row.leave_date),
                minutes: row.minutes,
                status: row.status,
            });
    }
    rows.into_iter()
        .map(|r| {
            let requests = by_id.remove(&r.id).unwrap_or_default();
            let sum = |status: &str| {
                requests
                    .iter()
                    .filter(|q| q.status == status)
                    .map(|q| i64::from(q.minutes))
                    .sum::<i64>()
            };
            let pending = sum("PENDING");
            let used = sum("APPROVED");
            let balance = (i64::from(r.minutes - r.manual_offset_minutes) - pending - used).max(0);
            let Json(snapshot) = r.snapshot;
            Ok(LeaveAccrualLedgerEntry {
                id: r.id,
                kind: r.kind,
                policy_code: r.policy_code,
                period_start: iso_date(r.period_start),
                period_end: iso_date(r.period_end),
                valid_from: iso_date(r.valid_from),
                valid_through: iso_date(r.valid_through),
                days: snapshot.result.days,
                minutes: r.minutes,
                manual_offset_minutes: r.manual_offset_minutes,
                manual_transferred_minutes: snapshot
                    .manual_transfers
                    .iter()
                    .map(|t| t.transferred_minutes)
                    .sum(),
                pending,
                used,
                available: if (r.valid_from..=r.valid_through).contains(&today) {
                    balance
                } else {
                    0
                },
                expired: if today > r.valid_through { balance } else { 0 },
                posted_at: js_iso_string(unix_ms(r.posted_at)).ok_or_else(ApiProblem::internal)?,
                rule_version: snapshot.result.rule_version,
                requests,
            })
        })
        .collect()
}

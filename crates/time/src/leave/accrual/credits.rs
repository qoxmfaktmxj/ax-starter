//! 수동 부여의 사용분, 미결분과 법정 권리로 전환할 수 있는 분수를 구분한다.
use std::collections::{BTreeMap, btree_map::Entry};

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    time::js_iso_string,
};
use ax_rules::{
    attendance::{parse_date, unix_ms},
    leave_accrual::Window,
};
use serde::{Deserialize, Serialize};
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    super::{LeavePolicy, read_balance},
    dto::ManualMatch,
};

// TS manualCredits의 반환 순서가 검토 버전에 들어간다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = LeaveAccrualManualGrant)]
pub(super) struct ManualGrant {
    grant_id: Uuid,
    minutes: i32,
    policy_id: Uuid,
    policy_year: i32,
    policy_code: String,
    #[schema(format = DateTime)]
    granted_at: String,
    unmatched_minutes: i64,
    legacy_available: i64,
    legacy_pending: i64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Transfer {
    pub grant_id: Uuid,
    pub minutes: i32,
    pub transferred_minutes: i32,
}

pub(super) async fn manual_credits(
    tx: &mut Tx,
    employee: Uuid,
    policy: &LeavePolicy,
    window: Option<&Window>,
    today: Date,
) -> Result<Vec<ManualGrant>, ApiProblem> {
    let (first, last) = if let Some(w) = window {
        (
            parse_date(&w.period_start)
                .ok_or_else(ApiProblem::internal)?
                .year(),
            parse_date(&w.valid_through)
                .ok_or_else(ApiProblem::internal)?
                .year(),
        )
    } else {
        (policy.year, policy.year)
    };
    let rows = sqlx::query!(
        r#"SELECT g.id, g.minutes, g.granted_at, p.id AS policy_id, p.year, p.code, p.name, p.unit,
                  coalesce(sum(m.minutes),0) AS "already!",
                  coalesce(sum(m.transferred_minutes),0) AS "transferred!"
           FROM leave_grants g JOIN leave_policies p ON p.id=g.policy_id
           LEFT JOIN leave_statutory_manual_matches m ON m.grant_id=g.id
           WHERE g.employee_id=$1 AND p.code=$2 AND p.year BETWEEN $3 AND $4
           GROUP BY g.id,p.id ORDER BY g.granted_at,g.id"#,
        employee,
        policy.code,
        first,
        last
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut history = BTreeMap::<Uuid, i64>::new();
    for row in &rows {
        *history.entry(row.policy_id).or_default() += row.already - row.transferred;
    }
    let mut balances = BTreeMap::new();
    let mut grants = Vec::new();
    for row in rows {
        let (used, pending) = match balances.entry(row.policy_id) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let source = LeavePolicy {
                    id: row.policy_id,
                    year: row.year,
                    code: row.code.clone(),
                    name: row.name,
                    unit: row.unit,
                };
                let b = read_balance(tx, employee, &source, today).await?;
                entry.insert((
                    (b.used - b.carry_used - b.statutory_used + b.carried_out
                        - history[&source.id])
                        .max(0),
                    (b.pending - b.carry_pending - b.statutory_pending).max(0),
                ))
            }
        };
        // 과거 사용과 미결 신청은 같은 기준에서 먼저 부여된 미대사분부터 배정한다.
        let unmatched_minutes = i64::from(row.minutes) - row.already;
        let historical = unmatched_minutes.min(*used);
        let legacy_pending = (unmatched_minutes - historical).min(*pending);
        *used -= historical;
        *pending -= legacy_pending;
        grants.push(ManualGrant {
            grant_id: row.id,
            minutes: row.minutes,
            policy_id: row.policy_id,
            policy_year: row.year,
            policy_code: row.code,
            granted_at: js_iso_string(unix_ms(row.granted_at)).ok_or_else(ApiProblem::internal)?,
            unmatched_minutes,
            legacy_available: unmatched_minutes - historical - legacy_pending,
            legacy_pending,
        });
    }
    Ok(grants)
}

pub(super) fn reconcile_manual_credits(
    grants: &[ManualGrant],
    requested: &[ManualMatch],
) -> Result<Vec<Transfer>, ApiProblem> {
    let by_id: BTreeMap<_, _> = grants.iter().map(|g| (g.grant_id.to_string(), g)).collect();
    requested.iter().map(|item| {
        let grant = by_id.get(&item.grant_id)
            .filter(|g| i64::from(item.minutes) <= g.unmatched_minutes)
            .ok_or_else(|| ApiProblem::invalid("같은 사원의 해당 기준 수동 부여와 미대사 분수를 확인하세요."))?;
        let transferred = grant.legacy_available.min(i64::from(item.minutes));
        if transferred < i64::from(item.minutes) && grant.legacy_pending > 0 {
            return Err(ApiProblem::conflict(
                "미결 수동 휴가 신청을 먼저 승인, 반려 또는 철회하여 권리 대사 범위를 확정하세요.", "LEAVE_CONFLICT"
            ));
        }
        Ok(Transfer {
            grant_id: grant.grant_id,
            minutes: item.minutes,
            transferred_minutes: i32::try_from(transferred).map_err(|_| ApiProblem::internal())?,
        })
    }).collect()
}

//! 효력일이 된 예약 개편안 적용. TS `packages/server/org-master/reorganization.ts:559-753`
//! `applyOne`, `applyDueReorganizations`. Phase 9 worker가 60초마다 부른다(이 Task는 스케줄러를 붙이지 않는다).

use ax_kernel::{
    ApiProblem,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    time::{BUSINESS_TIME_ZONE, business_date, server_time},
};
use ax_rules::reorganization::{self as rules, Change, OrgSnapshot, OrgState};
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

use super::{
    lock_hierarchy,
    service::{Filter, PlanStatus, load_plans, on, population},
};
use crate::{common::parse_id, org_master::iso};

/// TS `applyDueReorganizations`: 업무 시간대 오늘까지 효력일이 된 예약을 효력일, 확정 시각 순서로 20건까지
/// 개편안마다 별도 트랜잭션으로 적용한다. 개편안 하나의 오류는 기록만 하고 다음으로 넘어간다. 적용한 건수를
/// 돌려준다(검증 실패로 FAILED가 된 개편안은 세지 않는다).
pub async fn apply_due(pool: &PgPool) -> Result<u32, ApiProblem> {
    let due = sqlx::query_file_scalar!("src/reorganization/sql/apply/due.sql", BUSINESS_TIME_ZONE)
        .fetch_all(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let mut applied = 0;
    for id in due {
        match apply_one(pool, id).await {
            Ok(true) => applied += 1,
            Ok(false) => {}
            Err(problem) => {
                tracing::error!(error_type = %problem.code, "reorganization_apply_failed");
            }
        }
    }
    Ok(applied)
}

/// TS `applyOne`. 값을 돌려주면 커밋하고 오류면 롤백한다.
async fn apply_one(pool: &PgPool, id: Uuid) -> Result<bool, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let applied = run(&mut tx, id).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(applied)
}

/// JS `text.slice(0, units)`: UTF-16 코드 단위로 자른다. 서로게이트 쌍 가운데서 잘리면 남는 반쪽은
/// node-postgres가 UTF-8로 보낼 때 U+FFFD가 된다.
fn js_slice(text: &str, units: usize) -> String {
    let mut out = String::new();
    let mut used = 0;
    for c in text.chars() {
        let width = c.len_utf16();
        if used + width > units {
            if used < units {
                out.push('\u{FFFD}');
            }
            break;
        }
        out.push(c);
        used += width;
    }
    out
}

async fn run(tx: &mut Tx, id: Uuid) -> Result<bool, ApiProblem> {
    lock_hierarchy(tx).await?;
    let status = sqlx::query_file_scalar!("src/reorganization/sql/apply/status_lock.sql", id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    if status.as_deref() != Some(PlanStatus::Confirmed.as_str()) {
        return Ok(false);
    }
    let plan = load_plans(
        tx,
        Filter {
            id: Some(id),
            ..Filter::default()
        },
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(ApiProblem::internal)?;
    let now = server_time(tx).await?;
    if plan.effective_on > iso(business_date(now)) {
        return Ok(false);
    }
    let pop = population(tx).await?;
    let current = on(&pop, &pop.state, &plan.effective_on, false);
    let mut issues = rules::validate_plan(&current, &plan.changes, &pop.linked, &pop.labels);
    let moves: Vec<&str> = plan
        .changes
        .iter()
        .filter_map(|change| match change {
            Change::Assign { employee_id, .. } => Some(employee_id.as_str()),
            _ => None,
        })
        .collect();
    let latest = if moves.is_empty() {
        Vec::new()
    } else {
        let employees = moves
            .iter()
            .map(|raw| parse_id(raw))
            .collect::<Result<Vec<_>, _>>()?;
        sqlx::query_file!("src/reorganization/sql/apply/latest.sql", &employees)
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
    };
    for entry in &latest {
        if entry.effective_date > plan.effective_on {
            issues.push(format!(
                "효력일 이후 발령이 먼저 적용된 사원이 있습니다: {}",
                pop.labels
                    .get(&entry.employee_id)
                    .unwrap_or(&entry.employee_id)
            ));
        }
    }
    let reason = match plan.reason_id {
        Some(reason) => sqlx::query_file!("src/reorganization/sql/apply/reason.sql", reason)
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?,
        None => None,
    };
    if !moves.is_empty() && (reason.is_none() || plan.confirmed_by.is_none()) {
        issues.push("사원 이동에는 발령 사유를 선택하세요.".to_owned());
    }
    let event = |outcome| AuditEvent {
        actor_id: plan.confirmed_by,
        correlation_id: Uuid::new_v4(),
        action: "org.reorganization.apply".to_owned(),
        outcome,
        subject_ids: vec![plan.id.to_string()],
        changed_fields: vec!["status".to_owned()],
        source: "worker",
    };
    let row_version = plan
        .row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    if !issues.is_empty() {
        sqlx::query_file!(
            "src/reorganization/sql/apply/fail.sql",
            plan.id,
            js_slice(&issues.join(" "), 300),
            row_version
        )
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
        audit::write(tx, event(AuditOutcome::Failed)).await?;
        return Ok(false);
    }
    let next = rules::apply_plan(&current, &plan.changes, &plan.effective_on);
    // 신설 부서를 먼저 만들어 다른 변경이 참조할 수 있게 한다.
    let ordered = plan
        .changes
        .iter()
        .filter(|change| matches!(change, Change::Create { .. }))
        .chain(
            plan.changes
                .iter()
                .filter(|change| !matches!(change, Change::Create { .. })),
        );
    for change in ordered {
        match change {
            Change::Create {
                org_id,
                code,
                name,
                parent_id,
            } => {
                sqlx::query_file!(
                    "src/reorganization/sql/apply/create_org.sql",
                    parse_id(org_id)?,
                    code,
                    name,
                    parent_id.as_deref().map(parse_id).transpose()?
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            }
            Change::Assign {
                employee_id,
                org_id,
            } => {
                let employee = parse_id(employee_id)?;
                let person =
                    sqlx::query_file!("src/reorganization/sql/apply/employee_lock.sql", employee)
                        .fetch_one(&mut **tx)
                        .await
                        .map_err(|error| db_error(&error))?;
                let grade = latest
                    .iter()
                    .find(|entry| entry.employee_id == *employee_id)
                    .and_then(|entry| entry.grade.clone())
                    .unwrap_or_default();
                let assignment = |org: &str, state: &OrgState| {
                    json!({
                        "orgId": org,
                        "orgName": state.units.get(org).map_or("", |unit| unit.name.as_str()),
                        "grade": grade,
                        "position": person.position,
                    })
                };
                // 이동이 있으면 사유와 확정자는 위 검증으로 있다.
                let reason = reason.as_ref().ok_or_else(ApiProblem::internal)?;
                let actor = plan.confirmed_by.ok_or_else(ApiProblem::internal)?;
                sqlx::query_file!(
                    "src/reorganization/sql/apply/appointment.sql",
                    employee,
                    plan.effective_on,
                    reason.id,
                    reason.name,
                    assignment(&person.org_id, &current),
                    assignment(org_id, &next),
                    actor
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                sqlx::query_file!(
                    "src/reorganization/sql/apply/move_employee.sql",
                    employee,
                    parse_id(org_id)?,
                    now
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            }
            other => {
                // 검증을 통과했으므로 대상 부서는 현재 조직에 있다.
                let unit = current
                    .units
                    .get(other.org_id())
                    .ok_or_else(ApiProblem::internal)?;
                let snapshot = serde_json::to_value(OrgSnapshot {
                    name: unit.name.clone(),
                    parent_id: unit.parent_id.clone(),
                    closed_on: unit.closed_on.clone(),
                    manager_id: unit.manager_id.clone(),
                })
                .map_err(|_| ApiProblem::internal())?;
                sqlx::query_file!(
                    "src/reorganization/sql/apply/snapshot.sql",
                    plan.id,
                    other.org_id(),
                    snapshot
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                let (kind, name, parent) = match other {
                    Change::Rename { name, .. } => ("RENAME", Some(name.as_str()), None),
                    Change::Move { parent_id, .. } => (
                        "MOVE",
                        None,
                        parent_id.as_deref().map(parse_id).transpose()?,
                    ),
                    _ => ("CLOSE", None, None),
                };
                sqlx::query_file!(
                    "src/reorganization/sql/apply/change_org.sql",
                    parse_id(other.org_id())?,
                    kind,
                    name,
                    parent,
                    plan.effective_on
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            }
        }
    }
    sqlx::query_file!(
        "src/reorganization/sql/apply/applied.sql",
        plan.id,
        now,
        row_version
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    audit::write(tx, event(AuditOutcome::Success)).await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::js_slice;

    #[test]
    fn js_slice_counts_utf16_units() {
        assert_eq!(js_slice("가나다", 2), "가나");
        assert_eq!(js_slice("ab😀c", 3), "ab\u{FFFD}");
        assert_eq!(js_slice("ab😀c", 4), "ab😀");
        assert_eq!(js_slice("abc", 300), "abc");
    }
}

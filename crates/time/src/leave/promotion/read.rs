//! 동일 스냅샷에서 권리, 사용분과 촉진 이력을 조회한다.
use super::{Access, denied, dto::*, rights};
use crate::{policy, validation::work_date};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    http::search_params,
    time::{Clock, business_date, iso_date},
    validate::{Fields, parse_id},
    write,
};
use ax_rules::{
    attendance::{format_instant, unix_ms},
    leave_promotion as rules,
};
use sqlx::{PgPool, types::Json};
use std::collections::HashMap;
use uuid::Uuid;

async fn snapshot(pool: &PgPool, session: &Actor) -> Result<(Tx, Actor, Access), ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let access = rights(session, &actor)?;
    Ok((tx, actor, access))
}

#[derive(Default)]
pub(super) struct Usage {
    pub used: i64,
    pub pending: i64,
}

pub(super) async fn usage(tx: &mut Tx, ids: &[Uuid]) -> Result<HashMap<Uuid, Usage>, ApiProblem> {
    let mut result = HashMap::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let rows = sqlx::query!(
        r#"SELECT a.entitlement_id,
            coalesce(sum(a.minutes) FILTER (WHERE r.status='PENDING'),0) AS "pending!",
            coalesce(sum(a.minutes) FILTER (WHERE r.status='APPROVED'),0) AS "used!"
           FROM leave_statutory_allocations a JOIN leave_requests r ON r.id=a.request_id
           WHERE a.entitlement_id=ANY($1) GROUP BY a.entitlement_id"#,
        ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for row in rows {
        result.insert(
            row.entitlement_id,
            Usage {
                used: row.used,
                pending: row.pending,
            },
        );
    }
    Ok(result)
}

#[derive(Default)]
struct History {
    notices: Vec<LeavePromotionNotice>,
    plan: Option<LeavePromotionPlan>,
}

impl History {
    fn first(&self) -> Option<&LeavePromotionNotice> {
        self.notices.iter().find(|n| n.step == "FIRST")
    }
    fn second(&self) -> Option<&LeavePromotionNotice> {
        self.notices.iter().find(|n| n.step == "SECOND")
    }
    fn plan_state(&self) -> Option<rules::PlanState> {
        self.plan.as_ref().map(LeavePromotionPlan::state)
    }
    fn status(
        &self,
        schedule: &rules::LeavePromotionSchedule,
        day: &str,
    ) -> rules::LeavePromotionStatus {
        rules::assess(
            schedule,
            day,
            self.first().map(|n| n.in_window),
            self.plan_state(),
            self.second().map(|n| n.in_window),
        )
    }
}

async fn history(tx: &mut Tx, ids: &[Uuid]) -> Result<HashMap<Uuid, History>, ApiProblem> {
    let mut past = HashMap::<Uuid, History>::new();
    if ids.is_empty() {
        return Ok(past);
    }
    let notices=sqlx::query!(
        r#"SELECT n.entitlement_id,n.id,n.step,n.issued_at,n.issued_on,n.window_start,n.window_end,
             n.plan_due_on,n.remaining_minutes,n.required_minutes,
             n.designations AS "designations: Json<Vec<LeavePromotionUsage>>", n.in_window,n.outside_reason,
             r.read_at AS "read_at?"
           FROM leave_promotion_notices n LEFT JOIN leave_promotion_reads r ON r.notice_id=n.id
           WHERE n.entitlement_id=ANY($1) ORDER BY n.step"#,ids)
        .fetch_all(&mut **tx).await.map_err(|e|db_error(&e))?;
    for n in notices {
        past.entry(n.entitlement_id)
            .or_default()
            .notices
            .push(LeavePromotionNotice {
                id: n.id,
                step: n.step,
                issued_at: format_instant(unix_ms(n.issued_at)),
                issued_on: iso_date(n.issued_on),
                window_start: iso_date(n.window_start),
                window_end: iso_date(n.window_end),
                plan_due_on: n.plan_due_on.map(iso_date),
                remaining_minutes: n.remaining_minutes,
                required_minutes: n.required_minutes,
                designations: n.designations.0,
                in_window: n.in_window,
                outside_reason: n.outside_reason,
                read_at: n.read_at.map(|at| format_instant(unix_ms(at))),
            });
    }
    let plans = sqlx::query!(
        r#"SELECT entitlement_id,entries AS "entries: Json<Vec<LeavePromotionUsage>>",
             minutes,remaining_minutes,submitted_at,submitted_on,on_time
           FROM leave_promotion_plans WHERE entitlement_id=ANY($1)"#,
        ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for p in plans {
        past.entry(p.entitlement_id).or_default().plan = Some(LeavePromotionPlan {
            entries: p.entries.0,
            minutes: p.minutes,
            remaining_minutes: p.remaining_minutes,
            submitted_at: format_instant(unix_ms(p.submitted_at)),
            submitted_on: iso_date(p.submitted_on),
            on_time: p.on_time,
        });
    }
    Ok(past)
}

pub async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
    clock: Clock,
) -> Result<LeavePromotionWorkspace, ApiProblem> {
    let params = search_params(query);
    let view = params
        .get("view")
        .and_then(|v| v.as_str())
        .unwrap_or("self");
    let stage = params
        .get("stage")
        .and_then(|v| v.as_str())
        .unwrap_or("due");
    if !matches!(view, "manage" | "self") || !matches!(stage, "all" | "due") {
        return Err(ApiProblem::invalid("사용촉진 조회 조건을 확인하세요."));
    }
    let (mut tx, actor, access) = snapshot(pool, session).await?;
    let manage = view == "manage" || !access.can_self;
    if manage && !access.manage {
        return Err(denied());
    }
    let day = business_date(clock.now(&mut tx).await?);
    let today = iso_date(day);
    let rows=sqlx::query!(
        r#"SELECT t.id,t.kind,t.policy_code,t.valid_from,t.valid_through,t.minutes,t.manual_offset_minutes,
             e.id AS employee_id,e.employee_no,e.name,o.name AS org_name,coalesce(c.row_version,0) AS "row_version!"
           FROM leave_statutory_entitlements t
           JOIN employees e ON e.id=t.employee_id JOIN organizations o ON o.id=e.org_id
           LEFT JOIN leave_promotion_cases c ON c.entitlement_id=t.id
           WHERE e.deleted_at IS NULL AND (
             (NOT $1 AND t.employee_id=$2) OR
             ($1 AND t.valid_through >= $3 AND ($4 OR e.org_id=$5) AND t.employee_id IS DISTINCT FROM $2))
           ORDER BY CASE WHEN $1 THEN t.valid_through END ASC,
                    CASE WHEN NOT $1 THEN t.valid_through END DESC,t.id
           LIMIT (CASE WHEN $1 THEN 300 ELSE 100 END)"#,
           manage,actor.employee_id,day,access.all,actor.org_id)
        .fetch_all(&mut *tx).await.map_err(|e|db_error(&e))?;
    let ids = rows.iter().map(|r| r.id).collect::<Vec<_>>();
    let mut amounts = usage(&mut tx, &ids).await?;
    let mut past = history(&mut tx, &ids).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let mut lots = Vec::new();
    for row in rows {
        let amount = amounts.remove(&row.id).unwrap_or_default();
        let remaining_minutes = rules::remaining_minutes(
            row.minutes,
            row.manual_offset_minutes,
            amount.used,
            amount.pending,
        );
        let state = past.remove(&row.id).unwrap_or_default();
        let valid_from = iso_date(row.valid_from);
        let valid_through = iso_date(row.valid_through);
        let schedule = rules::schedule(&row.kind, &valid_from, &valid_through);
        let (next_action, due_on) = rules::next_action(
            &schedule,
            &today,
            remaining_minutes,
            state.first().and_then(|n| n.plan_due_on.as_deref()),
            state.plan_state(),
            state.second().is_some(),
        );
        if manage && stage == "due" && !next_action.is_due() {
            continue;
        }
        lots.push(LeavePromotionLot {
            entitlement_id: row.id,
            row_version: row.row_version,
            employee: LeavePromotionEmployee {
                id: row.employee_id,
                employee_no: row.employee_no,
                name: row.name,
                org_name: row.org_name,
            },
            kind: row.kind,
            policy_code: row.policy_code,
            valid_from,
            valid_through,
            minutes: row.minutes,
            remaining_minutes,
            status: state.status(&schedule, &today),
            schedule,
            notices: state.notices,
            plan: state.plan,
            next_action,
            due_on,
        });
    }
    Ok(LeavePromotionWorkspace {
        today,
        can_manage: access.manage,
        can_self: access.can_self,
        view: if manage { "manage" } else { "self" }.to_owned(),
        lots,
    })
}

pub async fn expiry(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
    clock: Clock,
) -> Result<LeaveExpiryBasisList, ApiProblem> {
    let invalid = || ApiProblem::invalid("미사용 연차 조회 기간을 확인하세요.");
    let params = search_params(query);
    let mut f = Fields::new(&params);
    let manage = if params.contains_key("view") {
        f.one_of("view", &["self", "manage"]).ok_or_else(invalid)? == "manage"
    } else {
        true
    };
    let filter = f.optional_uuid("employeeId").ok_or_else(invalid)?;
    let from = work_date(&mut f, "from").ok_or_else(invalid)?;
    let to = work_date(&mut f, "to").ok_or_else(invalid)?;
    if f.failed() || from > to {
        return Err(invalid());
    }
    let (mut tx, actor, access) = snapshot(pool, session).await?;
    if (manage && !access.manage) || (!manage && !access.can_self) {
        return Err(denied());
    }
    let day = business_date(clock.now(&mut tx).await?);
    let today = iso_date(day);
    let employee = if manage {
        filter.as_deref().map(parse_id).transpose()?
    } else {
        actor.employee_id
    };
    let rows=sqlx::query!(
        r#"SELECT t.id,t.employee_id,e.employee_no,e.org_id,t.kind,t.policy_code,t.valid_from,t.valid_through,
             t.minutes,t.manual_offset_minutes,r.snapshot->'input'->'schedule' AS "schedule?"
           FROM leave_statutory_entitlements t JOIN employees e ON e.id=t.employee_id
           JOIN leave_accrual_reviews r ON r.id=t.review_id
           WHERE e.deleted_at IS NULL AND t.valid_through BETWEEN $1::text::date AND $2::text::date
             AND t.valid_through < $3 AND ($4::uuid IS NULL OR t.employee_id=$4)
             AND ($5 OR e.org_id=$6)
           ORDER BY t.valid_through,t.id LIMIT 500"#,
           from,to,day,employee,!manage || access.all,actor.org_id)
        .fetch_all(&mut *tx).await.map_err(|e|db_error(&e))?;
    let ids = rows.iter().map(|r| r.id).collect::<Vec<_>>();
    let mut amounts = usage(&mut tx, &ids).await?;
    let mut past = history(&mut tx, &ids).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let mut items = Vec::new();
    for row in rows {
        let amount = amounts.remove(&row.id).unwrap_or_default();
        let state = past.remove(&row.id).unwrap_or_default();
        let valid_from = iso_date(row.valid_from);
        let valid_through = iso_date(row.valid_through);
        let status = state.status(
            &rules::schedule(&row.kind, &valid_from, &valid_through),
            &today,
        );
        let schedule = row.schedule.unwrap_or_default();
        let daily_minutes = if schedule["kind"] == "FULL_TIME" {
            schedule["standardDailyMinutes"]
                .as_i64()
                .and_then(|n| i32::try_from(n).ok())
                .filter(|n| *n != 0)
        } else {
            None
        };
        let source = if daily_minutes.is_some() {
            "ACCRUAL_REVIEW"
        } else if schedule["kind"] == "PART_TIME" {
            "PART_TIME_HOURS"
        } else {
            "UNKNOWN"
        };
        let basis = rules::expiry_basis(
            row.minutes,
            row.manual_offset_minutes,
            amount.used,
            amount.pending,
            daily_minutes,
            status,
        );
        let first = state.first();
        let second = state.second();
        items.push(LeaveExpiryBasis {
            entitlement_id: row.id,
            employee_id: row.employee_id,
            employee_no: row.employee_no,
            org_id: row.org_id,
            kind: row.kind,
            policy_code: row.policy_code,
            valid_from,
            valid_through,
            minutes: row.minutes,
            manual_offset_minutes: row.manual_offset_minutes,
            used_minutes: amount.used,
            pending_minutes: amount.pending,
            unused_minutes: basis.unused_minutes,
            unused_days: basis.unused_days,
            payout_required: basis.payout_required,
            daily_minutes,
            daily_minutes_source: source.to_owned(),
            promotion: LeaveExpiryPromotion {
                status,
                first_issued_on: first.map(|n| n.issued_on.clone()),
                first_in_window: first.map(|n| n.in_window),
                plan_submitted_on: state.plan.as_ref().map(|p| p.submitted_on.clone()),
                plan_on_time: state.plan.as_ref().map(|p| p.on_time),
                second_issued_on: second.map(|n| n.issued_on.clone()),
                second_in_window: second.map(|n| n.in_window),
            },
            rule_version: rules::RULE_VERSION.to_owned(),
        });
    }
    Ok(LeaveExpiryBasisList {
        today,
        from,
        to,
        items,
    })
}

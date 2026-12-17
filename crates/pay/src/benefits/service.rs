//! 정책과 신청의 잠금, 심사와 회수. 업무별 재인가가 서명 조회보다 앞선다.
use super::{Operation, conflict, dto::*, forbidden, identity, not_found, read::current_usage};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, db_error},
    lock,
    time::{business_date, db_today, iso_date},
    validate::parse_id,
    version,
};
use sqlx::PgPool;

fn budget_period<'a>(cycle: &str, today: &'a str) -> Option<&'a str> {
    match cycle {
        "ONCE" => None,
        "ANNUAL" => Some(&today[..4]),
        _ => Some(&today[..7]),
    }
}

pub(super) async fn save(
    pool: &PgPool,
    session: &Actor,
    cmd: BenefitPolicyCommand,
) -> Result<BenefitResult, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = identity(&mut tx, session, Operation::Write).await?;
    let actor_org = actor.org_id.map(|id| id.to_string());
    if !actor.can_manage || (!actor.global && cmd.org_id != actor_org) {
        return Err(forbidden());
    }
    let org_id = cmd.org_id.as_deref().map(parse_id).transpose()?;
    if let Some(org) = org_id {
        sqlx::query_scalar!(
            "SELECT id FROM organizations WHERE id=$1 FOR KEY SHARE",
            org
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::invalid("대상 조직을 확인하세요."))?;
    }
    let existing = if let Some(id) = cmd.id.as_deref() {
        Some(
            sqlx::query!(
                "SELECT org_id,code,budget_cycle,limit_amount,row_version FROM benefit_policies WHERE id=$1 FOR UPDATE",
                parse_id(id)?
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?
            .filter(|p| actor.global || p.org_id == actor.org_id)
            .ok_or_else(not_found)?,
        )
    } else {
        None
    };
    cmd.command()
        .perform(tx, session, |mut tx, id| async move {
            let cycle = match (cmd.cycle, &existing) {
                (Some(cycle), _) => cycle,
                (None, Some(policy)) => policy.budget_cycle.as_str(),
                (None, None) => "ONCE",
            };
            if let Some(ref policy) = existing {
                if policy.code != cmd.code || policy.org_id.map(|id| id.to_string()) != cmd.org_id {
                    return Err(ApiProblem::invalid("등록한 지원항목의 코드와 대상 조직은 고정됩니다."));
                }
                if policy.budget_cycle != cycle {
                    return Err(ApiProblem::invalid("등록한 지원항목의 한도 주기는 변경할 수 없습니다."));
                }
                if Some(i64::from(policy.row_version)) != cmd.row_version {
                    return Err(conflict("기준이 변경되었습니다. 목록을 다시 조회하세요."));
                }
                if cycle != "ONCE" && cmd.limit_amount < policy.limit_amount {
                    let (_, today) = db_today(&mut tx).await?;
                    let period = budget_period(cycle, &today);
                    let over = sqlx::query_scalar!(
                        "SELECT employee_id FROM benefit_requests WHERE policy_id=$1 AND budget_period=$2
                       AND status IN ('PENDING','APPROVED') GROUP BY employee_id
                     HAVING sum(CASE WHEN status='PENDING' THEN amount ELSE approved_amount END)>$3::integer LIMIT 1",
                        id,
                        period,
                        cmd.limit_amount
                    )
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(|e| db_error(&e))?;
                    if over.is_some() {
                        return Err(conflict("이번 기간의 심사 중 금액과 승인 누계보다 한도를 낮출 수 없습니다."));
                    }
                }
                sqlx::query!(
                    "UPDATE benefit_policies SET budget_cycle=$2,org_id=$3,code=$4,name=$5,limit_amount=$6,
                 starts_on=$7::text::date,ends_on=$8::text::date,active=$9,payroll_kind=$10,row_version=$11 WHERE id=$1",
                    id,
                    cycle,
                    org_id,
                    cmd.code,
                    cmd.name,
                    cmd.limit_amount,
                    cmd.starts_on,
                    cmd.ends_on,
                    cmd.active,
                    cmd.payroll_kind,
                    version::next(policy.row_version)?
                )
                .execute(&mut *tx)
                .await
                .map_err(|e| db_error(&e))?;
            } else {
                let created = sqlx::query!(
                    "INSERT INTO benefit_policies(id,budget_cycle,org_id,code,name,limit_amount,starts_on,ends_on,active,payroll_kind)
                 VALUES ($1,$2,$3,$4,$5,$6,$7::text::date,$8::text::date,$9,$10) ON CONFLICT DO NOTHING",
                    id,
                    cycle,
                    org_id,
                    cmd.code,
                    cmd.name,
                    cmd.limit_amount,
                    cmd.starts_on,
                    cmd.ends_on,
                    cmd.active,
                    cmd.payroll_kind
                )
                .execute(&mut *tx)
                .await
                .map_err(|e| db_error(&e))?;
                if created.rows_affected() == 0 {
                    return Err(conflict("해당 범위에 이미 같은 지원항목 코드가 있습니다."));
                }
            }
            Ok((tx, vec!["cycle", "orgId", "code", "name", "limitAmount", "startsOn", "endsOn", "active", "payrollKind"]))
        })
        .await
}

pub(super) async fn submit(
    pool: &PgPool,
    session: &Actor,
    cmd: BenefitRequestCommand,
) -> Result<BenefitResult, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = identity(&mut tx, session, Operation::Write).await?;
    let (true, Some(employee_id), Some(org_id)) =
        (actor.can_apply, actor.employee_id, actor.org_id)
    else {
        return Err(forbidden());
    };
    let policy = sqlx::query!(
        "SELECT id,row_version,active,starts_on,ends_on,limit_amount,budget_cycle,payroll_kind,name
         FROM benefit_policies WHERE id=$1 AND (org_id IS NULL OR org_id=$2) FOR SHARE",
        parse_id(&cmd.policy_id)?,
        org_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    cmd.command()
        .perform(tx, session, |mut tx, id| async move {
            if cmd.policy_version != i64::from(policy.row_version) {
                return Err(conflict("선택한 기준이 변경되었습니다. 목록을 다시 조회하세요."));
            }
            let (at, today) = db_today(&mut tx).await?;
            if !policy.active || today < iso_date(policy.starts_on) || today > iso_date(policy.ends_on) {
                return Err(ApiProblem::invalid("신청 가능한 기간을 확인하세요."));
            }
            if cmd.amount > policy.limit_amount {
                return Err(ApiProblem::invalid("신청 금액은 지원 한도 이하여야 합니다."));
            }
            let period = budget_period(&policy.budget_cycle, &today);
            let policy_id = policy.id;
            if let Some(period) = period {
                lock::xact_text(
                    &mut tx,
                    &format!("benefits.budget/{employee_id}/{policy_id}/{period}"),
                ).await?;
                let used = current_usage(&mut tx, employee_id, &today, Some(policy_id))
                    .await?
                    .remove(&policy_id)
                    .unwrap_or_default();
                if i64::from(cmd.amount) + used.pending_amount + used.approved_total > i64::from(policy.limit_amount) {
                    return Err(conflict("신청 금액이 이번 기간의 남은 한도를 초과합니다."));
                }
            }
            let created = sqlx::query!(
                "INSERT INTO benefit_requests(id,employee_id,org_id,policy_id,policy_version,benefit_name,budget_period,
                 limit_amount,payroll_kind,amount,description,submitted_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING",
                id,
                employee_id,
                org_id,
                policy_id,
                policy.row_version,
                policy.name,
                period,
                policy.limit_amount,
                policy.payroll_kind,
                cmd.amount,
                cmd.description,
                at
            )
            .execute(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            if created.rows_affected() == 0 {
                return Err(conflict("이 지원항목에 접수 또는 승인된 신청이 있습니다."));
            }
            Ok((tx, vec!["status", "policyId", "amount", "description"]))
        })
        .await
}

pub(super) async fn decide(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    cmd: BenefitDecisionCommand,
) -> Result<BenefitResult, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = identity(&mut tx, session, Operation::Decide).await?;
    if !actor.can_manage {
        return Err(forbidden());
    }
    let request_id = parse_id(id)?;
    let target = sqlx::query_scalar!(
        "SELECT employee_id FROM benefit_requests WHERE id=$1 AND ($2 OR org_id=$3)",
        request_id,
        actor.global,
        actor.org_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    if actor.linked_employee_id == Some(target) {
        return Err(forbidden());
    }
    let mut employees = vec![target];
    employees.extend(actor.linked_employee_id);
    let locked = sqlx::query!(
        "SELECT id,org_id,status FROM employees WHERE id=ANY($1) AND deleted_at IS NULL ORDER BY id FOR UPDATE",
        &employees
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let person_org = locked.iter().find(|r| r.id == target).map(|r| r.org_id);
    if !actor.global {
        if !locked.iter().any(|r| {
            Some(r.id) == actor.linked_employee_id
                && r.status == "ACTIVE"
                && Some(r.org_id) == actor.org_id
        }) {
            return Err(forbidden());
        }
        if person_org != actor.org_id {
            return Err(not_found());
        }
    }
    let row = sqlx::query!(
        "SELECT status,row_version,amount,payroll_kind,submitted_at,org_id,employee_id
         FROM benefit_requests WHERE id=$1 AND ($2 OR org_id=$3) FOR UPDATE",
        request_id,
        actor.global,
        actor.org_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    cmd.command(id)
        .perform(tx, session, |mut tx, id| async move {
            if row.status != "PENDING" || i64::from(row.row_version) != cmd.row_version {
                return Err(conflict("이미 처리되었거나 변경된 신청입니다."));
            }
            let (status, approved_amount, reason, payroll_month, fields) = match cmd.decision {
                BenefitDecision::Approved { approved_amount, payroll_month } => {
                    if approved_amount > row.amount {
                        return Err(ApiProblem::invalid("승인 금액은 신청 금액 이하여야 합니다."));
                    }
                    let mut fields = vec!["status", "approvedAmount"];
                    if row.payroll_kind.is_some() {
                        let submitted_on = iso_date(business_date(row.submitted_at));
                        let month = payroll_month
                            .as_deref()
                            .filter(|m| *m >= &submitted_on[..7])
                            .ok_or_else(|| ApiProblem::invalid("신청 월 또는 이후의 급여 반영 월을 선택하세요."))?;
                        if person_org != Some(row.org_id) {
                            return Err(conflict("신청 이후 소속이 변경되었습니다. 반려 후 현재 소속에서 다시 신청해야 합니다."));
                        }
                        let finalized = sqlx::query_scalar!(
                            "SELECT id FROM payroll_runs WHERE employee_id=$1 AND month=$2 AND finalized_at IS NOT NULL",
                            row.employee_id,
                            month
                        )
                        .fetch_optional(&mut *tx)
                        .await
                        .map_err(|e| db_error(&e))?;
                        if finalized.is_some() {
                            return Err(conflict("이미 확정된 급여입니다. 이후 반영 월을 선택하세요."));
                        }
                        fields.push("payrollMonth");
                    } else if payroll_month.is_some() {
                        return Err(ApiProblem::invalid("급여 반영 대상 신청에만 반영 월을 지정할 수 있습니다."));
                    }
                    ("APPROVED", Some(approved_amount), None, payroll_month, fields)
                }
                BenefitDecision::Rejected { reason } => ("REJECTED", None, Some(reason), None, vec!["status", "reason"]),
            };
            sqlx::query!(
                "UPDATE benefit_requests SET status=$2,approved_amount=$3,reason=$4,payroll_month=$5,
                row_version=$6,decided_at=clock_timestamp(),decided_by=$7 WHERE id=$1",
                id,
                status,
                approved_amount,
                reason,
                payroll_month,
                version::next(row.row_version)?,
                session.actor_id
            )
            .execute(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok((tx, fields))
        })
        .await
}

pub(super) async fn withdraw(
    pool: &PgPool,
    session: &Actor,
    id: &str,
    cmd: BenefitWithdrawCommand,
) -> Result<BenefitResult, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = identity(&mut tx, session, Operation::Write).await?;
    let employee_id = actor.employee_id.ok_or_else(forbidden)?;
    let row = sqlx::query!(
        "SELECT status,row_version FROM benefit_requests WHERE id=$1 AND employee_id=$2 FOR UPDATE",
        parse_id(id)?,
        employee_id
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(not_found)?;
    cmd.command(id)
        .perform(tx, session, |mut tx, id| async move {
            if row.status != "PENDING" || i64::from(row.row_version) != cmd.row_version {
                return Err(conflict("회수하려는 신청 상태가 변경되었습니다. 다시 조회하세요."));
            }
            sqlx::query!(
                "UPDATE benefit_requests SET status='WITHDRAWN',row_version=$2,decided_at=clock_timestamp(),decided_by=$3
             WHERE id=$1",
                id,
                version::next(row.row_version)?,
                session.actor_id
            )
            .execute(&mut *tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok((tx, vec!["status", "decidedAt", "decidedBy"]))
        })
        .await
}

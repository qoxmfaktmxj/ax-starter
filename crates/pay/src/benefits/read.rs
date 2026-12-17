use super::{Identity, Operation, dto::*, identity};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    http::search_param,
    time::{db_today, js_iso_string},
    validate::js_number,
};
use sqlx::PgPool;
use std::collections::HashMap;
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Default)]
pub(super) struct Usage {
    pub pending_amount: i64,
    pub approved_total: i64,
}

pub(super) async fn current_usage(
    tx: &mut Tx,
    employee_id: Uuid,
    today: &str,
    policy_id: Option<Uuid>,
) -> Result<HashMap<Uuid, Usage>, ApiProblem> {
    let rows = sqlx::query!(
        r#"SELECT policy_id,
            coalesce(sum(amount) FILTER (WHERE status='PENDING'),0) AS "pending!",
            coalesce(sum(approved_amount) FILTER (WHERE status='APPROVED'),0) AS "approved!"
           FROM benefit_requests WHERE employee_id=$1 AND ($2::uuid IS NULL OR policy_id=$2)
             AND status IN ('PENDING','APPROVED')
             AND (budget_period IS NULL OR budget_period IN ($3,$4)) GROUP BY policy_id"#,
        employee_id,
        policy_id,
        &today[..4],
        &today[..7]
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(rows
        .into_iter()
        .map(|r| {
            (
                r.policy_id,
                Usage {
                    pending_amount: r.pending,
                    approved_total: r.approved,
                },
            )
        })
        .collect())
}

async fn available(
    tx: &mut Tx,
    actor: &Identity,
    today: &str,
) -> Result<Vec<AvailableBenefitPolicy>, ApiProblem> {
    let (true, Some(org_id), Some(employee_id)) =
        (actor.can_apply, actor.org_id, actor.employee_id)
    else {
        return Ok(vec![]);
    };
    let policies = sqlx::query_as!(
        BenefitPolicy,
        r#"SELECT id,org_id,code,name,limit_amount,budget_cycle AS cycle,
                  starts_on::text AS "starts_on!",ends_on::text AS "ends_on!",active,payroll_kind,row_version
           FROM benefit_policies WHERE (org_id IS NULL OR org_id=$1)
             AND active AND $2::text::date BETWEEN starts_on AND ends_on ORDER BY name,code"#,
        org_id,
        today
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if policies.is_empty() {
        return Ok(vec![]);
    }
    let mut amounts = current_usage(tx, employee_id, today, None).await?;
    Ok(policies
        .into_iter()
        .filter_map(|policy| {
            let used = amounts.remove(&policy.id);
            if policy.cycle == "ONCE" && used.is_some() {
                return None;
            }
            let Usage {
                pending_amount,
                approved_total,
            } = used.unwrap_or_default();
            let available_amount =
                (i64::from(policy.limit_amount) - pending_amount - approved_total).max(0);
            Some(AvailableBenefitPolicy {
                policy,
                pending_amount,
                approved_total,
                available_amount,
            })
        })
        .collect())
}

fn page(query: Option<&str>, name: &str) -> i64 {
    let value = search_param(query, name).as_deref().map_or(1.0, js_number);
    if value.fract() == 0.0 && (1.0..=100000.0).contains(&value) {
        value as i64
    } else {
        1
    }
}

fn instant(at: OffsetDateTime) -> Result<String, ApiProblem> {
    let ms = at.unix_timestamp_nanos().div_euclid(1_000_000) as i64;
    js_iso_string(ms).ok_or_else(ApiProblem::internal)
}

async fn requests(
    tx: &mut Tx,
    actor: &Identity,
    inbox: bool,
    page: i64,
) -> Result<(Vec<BenefitRequest>, i64), ApiProblem> {
    if (inbox && !actor.can_manage) || (!inbox && actor.employee_id.is_none()) {
        return Ok((vec![], 1));
    }
    // 같은 조회 범위로 전체 페이지 수와 마지막 페이지까지 제한한 목록을 얻는다.
    let rows = sqlx::query!(
        r#"WITH visible AS (
               SELECT r.id,r.submitted_at FROM benefit_requests r JOIN employees e ON e.id=r.employee_id
               WHERE (NOT $1 AND r.employee_id=$2) OR
                     ($1 AND r.status='PENDING' AND ($3 OR (r.org_id=$4 AND e.org_id=$4))
                       AND r.employee_id IS DISTINCT FROM $5)
           ), pages AS (SELECT greatest(1,(count(*)+19)/20) AS total FROM visible),
           selected AS (
               SELECT id FROM visible ORDER BY submitted_at DESC,id DESC LIMIT 20
               OFFSET (SELECT (least(total,$6::bigint)-1)*20 FROM pages)
           )
           SELECT p.total AS "pages!",r.id,r.policy_id,r.benefit_name,e.name AS employee_name,
             o.name AS org_name,r.limit_amount,r.budget_period,r.amount,r.description,r.status,
             r.approved_amount,r.payroll_kind,r.payroll_month,r.reason,r.row_version,r.submitted_at,r.decided_at
           FROM selected s JOIN benefit_requests r ON r.id=s.id JOIN employees e ON e.id=r.employee_id
             JOIN organizations o ON o.id=r.org_id CROSS JOIN pages p
           ORDER BY r.submitted_at DESC,r.id DESC"#,
        inbox,
        actor.employee_id,
        actor.global,
        actor.org_id,
        actor.linked_employee_id,
        page
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let pages = rows.first().map_or(1, |r| r.pages);
    let mut items = Vec::with_capacity(rows.len());
    for r in rows {
        let withdrawn_at = if r.status == "WITHDRAWN" {
            r.decided_at.map(instant).transpose()?
        } else {
            None
        };
        items.push(BenefitRequest {
            id: r.id,
            policy_id: r.policy_id,
            benefit_name: r.benefit_name,
            employee_name: r.employee_name,
            org_name: r.org_name,
            limit_amount: r.limit_amount,
            budget_period: r.budget_period,
            amount: r.amount,
            description: r.description,
            status: r.status,
            approved_amount: r.approved_amount,
            payroll_kind: r.payroll_kind,
            payroll_month: r.payroll_month,
            reason: r.reason,
            row_version: r.row_version,
            submitted_at: instant(r.submitted_at)?,
            withdrawn_at,
        });
    }
    Ok((items, pages))
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<BenefitsWorkspace, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = identity(&mut tx, session, Operation::Read).await?;
    let (_, today) = db_today(&mut tx).await?;
    let policies = available(&mut tx, &actor, &today).await?;
    let (manageable_policies, organizations) = if actor.can_manage {
        let policies = sqlx::query_as!(
            BenefitPolicy,
            r#"SELECT id,org_id,code,name,limit_amount,budget_cycle AS cycle,
               starts_on::text AS "starts_on!",ends_on::text AS "ends_on!",active,payroll_kind,row_version
               FROM benefit_policies WHERE $1 OR org_id=$2 ORDER BY name,code"#,
            actor.global,
            actor.org_id
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let orgs = sqlx::query_as!(
            BenefitOrganization,
            "SELECT id,name FROM organizations WHERE $1 OR id=$2 ORDER BY name",
            actor.global,
            actor.org_id
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        (policies, orgs)
    } else {
        (vec![], vec![])
    };
    let (history, history_page_count) =
        requests(&mut tx, &actor, false, page(query, "historyPage")).await?;
    let (inbox, inbox_page_count) =
        requests(&mut tx, &actor, true, page(query, "inboxPage")).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(BenefitsWorkspace {
        today,
        can_apply: actor.can_apply,
        can_manage: actor.can_manage,
        can_manage_global: actor.global,
        organizations,
        policies,
        manageable_policies,
        history,
        inbox,
        history_page_count,
        inbox_page_count,
    })
}

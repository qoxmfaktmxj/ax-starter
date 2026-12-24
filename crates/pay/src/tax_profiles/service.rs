//! 지급일 기준 조회는 조직 범위를 호출자가 확인한다. 관리 화면은 사원과 이력 모두 범위를 적용한다.
use super::dto::*;
use crate::{
    payroll::{
        access::{manager_access, require_manager, scoped_org},
        profile::{Employee, PayrollProfileResult, audit_read, scoped_employee},
    },
    policy,
};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{self, Tx, db_error},
    time::{app_today, iso_date, timestamp},
    validate::parse_id,
    version, write,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::HashSet;
use time::{Date, OffsetDateTime};
use uuid::Uuid;

fn missing() -> ApiProblem {
    ApiProblem::not_found("과세 프로필을 찾을 수 없습니다.")
}
fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PAYROLL_TAX_PROFILE_CONFLICT")
}

#[derive(Debug, Clone)]
pub struct TaxProfile {
    pub id: Uuid,
    pub employee_id: Uuid,
    pub org_id: Uuid,
    pub effective_from: Date,
    pub family_count: i32,
    pub eligible_children: i32,
    pub rate: i32,
    pub meal_exempt: bool,
    pub row_version: i32,
    reason: String,
    status: String,
    created_at: OffsetDateTime,
    cancelled_at: Option<OffsetDateTime>,
    cancellation_reason: Option<String>,
}

pub fn tax_profile_summary(row: &TaxProfile) -> TaxProfileSummary {
    TaxProfileSummary {
        effective_from: iso_date(row.effective_from),
        family_count: row.family_count,
        eligible_children: row.eligible_children,
        rate: row.rate,
        meal_exempt: row.meal_exempt,
    }
}

async fn profiles(
    tx: &mut Tx,
    employee: Uuid,
    org: Option<Uuid>,
    as_of: Option<&str>,
) -> Result<Vec<TaxProfile>, ApiProblem> {
    let limit = if as_of.is_some() { 1_i64 } else { 50 };
    sqlx::query_as!(
        TaxProfile,
        r#"SELECT id,employee_id,org_id,effective_from,family_count,eligible_children,withholding_rate AS rate,
                  meal_exempt,row_version,reason,status::text AS "status!",created_at,cancelled_at,cancellation_reason
           FROM payroll_tax_profiles WHERE employee_id=$1 AND ($2::uuid IS NULL OR org_id=$2)
             AND ($3::text IS NULL OR (status='ACTIVE' AND effective_from<=$3::text::date))
           ORDER BY effective_from DESC,created_at DESC LIMIT $4"#,
        employee,
        org,
        as_of,
        limit
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub async fn tax_profile_at(
    tx: &mut Tx,
    employee_id: Uuid,
    date: Date,
) -> Result<Option<TaxProfile>, ApiProblem> {
    Ok(profiles(tx, employee_id, None, Some(&iso_date(date)))
        .await?
        .pop())
}

async fn finalized(tx: &mut Tx, ids: &[String]) -> Result<HashSet<String>, ApiProblem> {
    if ids.is_empty() {
        return Ok(HashSet::new());
    }
    let rows = sqlx::query_scalar!(
        r#"SELECT snapshot->'withholdingEvidence'->>'taxProfileId' AS "profile_id!"
           FROM payroll_runs WHERE finalized_at IS NOT NULL
             AND snapshot->'withholdingEvidence'->>'taxProfileId'=ANY($1::text[])"#,
        ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(rows.into_iter().collect())
}

fn profile_view(
    row: TaxProfile,
    can_write: bool,
    used: &HashSet<String>,
) -> Result<PayrollTaxProfile, ApiProblem> {
    let can_cancel = can_write && row.status == "ACTIVE" && !used.contains(&row.id.to_string());
    Ok(PayrollTaxProfile {
        summary: tax_profile_summary(&row),
        id: row.id,
        reason: row.reason,
        row_version: row.row_version,
        status: row.status,
        can_cancel,
        created_at: timestamp(row.created_at)?,
        cancelled_at: row.cancelled_at.map(timestamp).transpose()?,
        cancellation_reason: row.cancellation_reason,
    })
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: TaxProfileQuery,
) -> Result<PayrollTaxProfileOverview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let can_write = manager_access(session, &actor, false)?;
    let org = scoped_org(&actor)?;
    let employee = scoped_employee(&mut tx, parse_id(&query.employee_id)?, org, false).await?;
    let today = app_today();
    let as_of = query.as_of.unwrap_or_else(|| today.clone());
    let active = profiles(&mut tx, employee.id, org, Some(&as_of))
        .await?
        .pop();
    let history = profiles(&mut tx, employee.id, org, None).await?;
    // 과거 기준일의 활성 프로필은 최근 이력 50건에 없을 수 있다.
    let ids = history
        .iter()
        .chain(active.iter())
        .map(|row| row.id.to_string())
        .collect::<Vec<_>>();
    let used = finalized(&mut tx, &ids).await?;
    let view = |row| profile_view(row, can_write, &used);
    let overview = PayrollTaxProfileOverview {
        today,
        as_of,
        employee_id: employee.id,
        can_write,
        active: active.map(view).transpose()?,
        history: history.into_iter().map(view).collect::<Result<_, _>>()?,
    };
    audit_read(&mut tx, &actor, "payroll.taxProfile.read", employee.id).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(overview)
}

async fn target(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    cmd: &PayrollTaxProfileCommand,
) -> Result<Employee, ApiProblem> {
    require_manager(session, actor, true)?;
    let org = scoped_org(actor)?;
    let employee_id = match cmd {
        PayrollTaxProfileCommand::Schedule { employee_id, .. } => parse_id(employee_id)?,
        PayrollTaxProfileCommand::Cancel { profile_id, .. } => sqlx::query_scalar!(
            "SELECT employee_id FROM payroll_tax_profiles WHERE id=$1 AND ($2::uuid IS NULL OR org_id=$2)",
            parse_id(profile_id)?,
            org
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)?,
    };
    scoped_employee(tx, employee_id, org, true).await
}

async fn apply(
    tx: &mut Tx,
    actor_id: Uuid,
    employee: &Employee,
    cmd: &PayrollTaxProfileCommand,
) -> Result<Value, ApiProblem> {
    let saved = match cmd {
        PayrollTaxProfileCommand::Schedule {
            effective_from,
            family_count,
            eligible_children,
            rate,
            meal_exempt,
            reason,
            ..
        } => {
            employee.check_effective_from(effective_from)?;
            sqlx::query_as!(
                PayrollProfileResult,
                "INSERT INTO payroll_tax_profiles(employee_id,org_id,effective_from,family_count,eligible_children,
                     withholding_rate,meal_exempt,reason,created_by)
                 VALUES ($1,$2,$3::text::date,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id,row_version",
                employee.id,
                employee.org_id,
                effective_from,
                *family_count,
                *eligible_children,
                *rate,
                *meal_exempt,
                reason,
                actor_id
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .ok_or_else(|| conflict("같은 효력일에 활성 과세 프로필이 있습니다. 기존 프로필을 취소하고 다시 등록하세요."))?
        }
        PayrollTaxProfileCommand::Cancel {
            profile_id,
            row_version,
            reason,
            ..
        } => {
            let locked = sqlx::query!(
                r#"SELECT id,row_version,status::text AS "status!" FROM payroll_tax_profiles WHERE id=$1 FOR UPDATE"#,
                parse_id(profile_id)?
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            if i64::from(locked.row_version) != *row_version {
                return Err(conflict("과세 프로필이 변경되었습니다. 다시 조회하세요."));
            }
            if locked.status != "ACTIVE" {
                return Err(conflict("이미 취소한 과세 프로필입니다."));
            }
            if !finalized(tx, &[locked.id.to_string()]).await?.is_empty() {
                return Err(conflict(
                    "확정 급여에 사용한 과세 프로필은 취소할 수 없습니다. 새 효력일로 등록하세요.",
                ));
            }
            sqlx::query_as!(
                PayrollProfileResult,
                "UPDATE payroll_tax_profiles SET status='CANCELLED',row_version=$2,
                     cancelled_at=date_trunc('milliseconds',$3::timestamptz),cancelled_by=$4,cancellation_reason=$5
                 WHERE id=$1 RETURNING id,row_version",
                locked.id,
                version::next(locked.row_version)?,
                OffsetDateTime::now_utc(),
                actor_id,
                reason
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
        }
    };
    Ok(json!(saved))
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: PayrollTaxProfileCommand,
) -> Result<Value, ApiProblem> {
    let (action, key, fields) = cmd.metadata();
    let payload = cmd.hash_input();
    let cmd = &cmd;
    write::authorized_write(
        pool,
        session,
        policy,
        action,
        &[],
        |mut tx, actor| async move {
            let employee = match target(&mut tx, session, &actor, cmd).await {
                Ok(employee) => employee,
                Err(error) => return (tx, Err(error)),
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                action,
                key,
                &payload,
                fields,
                |mut tx| async move {
                    let result = apply(&mut tx, actor_id, &employee, cmd).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

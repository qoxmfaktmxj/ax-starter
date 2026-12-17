//! 급여 쓰기. 재전송에도 현재 권한과 대상 사원을 확인하고 새 명령만 월별 근거를 잠근다.
use super::{
    access::{forbidden, require_manager},
    calculate::calculate,
    dto::*,
    input::*,
    insurance::{current_notices, save_notice},
    register::register_target,
    salary_basis::{self, PayrollSalaryBasis},
    service::{self, Closure, DraftCheck, RETIRED, Run, Staff, UNCLOSED, conflict},
    tax,
};
use crate::{policy, tax_profiles::TaxProfile};
use ax_finance::posting::{
    PAYROLL_ACCOUNT_TYPES, PayrollAccrual, PayrollJournalRole, PayrollPostingLine, PostingDetails,
    assert_posting_open, post_payroll_accrual,
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    money::Money,
    version, write,
};
use ax_rules::{
    attendance::parse_date,
    day_work::{WorkDay, month_end},
    payroll_tax::PAYABLE_ACCOUNT,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use std::collections::HashMap;
use time::{Date, OffsetDateTime};

pub(super) struct LockedInputs {
    pub run: Option<Run>,
    pub closure: Closure,
    pub benefits: Vec<PayrollBenefit>,
    pub salary_basis: PayrollSalaryBasis,
    pub notices: Vec<PayrollInsuranceNotice>,
    tax_profile: Option<TaxProfile>,
}

async fn lock_inputs(
    tx: &mut Tx,
    actor: &Actor,
    person: &Staff,
    month: &str,
    expected: Option<i64>,
) -> Result<LockedInputs, ApiProblem> {
    let run = sqlx::query_as!(
        Run,
        r#"SELECT id,org_id,month,row_version,finalized_at,snapshot AS "snapshot: Json<PayrollSnapshot>"
           FROM payroll_runs WHERE employee_id=$1 AND month=$2 FOR UPDATE"#,
        person.id,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if run.as_ref().is_some_and(|r| r.org_id != person.org_id) {
        return Err(forbidden());
    }
    let org = (actor.data_scope == DataScope::Org).then_some(person.org_id);
    let salary_basis = salary_basis::read_basis(tx, person, month, org).await?;
    let evidence = run
        .as_ref()
        .and_then(|r| r.snapshot.evidence.salary_basis_evidence.as_ref());
    if salary_basis::outside_scope(tx, org, Some(&salary_basis), evidence).await? {
        return Err(forbidden());
    }
    if run.as_ref().is_some_and(Run::finalized) {
        return Err(conflict("이미 확정한 급여입니다."));
    }
    if person.after_retirement(month) {
        return Err(conflict(RETIRED));
    }
    if run.as_ref().map(|r| i64::from(r.row_version)) != expected {
        return Err(conflict("급여 결과가 변경되었습니다. 다시 조회하세요."));
    }
    let closure = sqlx::query_as!(
        Closure,
        r#"SELECT version,closed_at,days AS "days: Json<Vec<WorkDay>>" FROM day_work_closures
           WHERE org_id=$1 AND employee_id=$2 AND month=$3 FOR SHARE"#,
        person.org_id,
        person.id,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| conflict(UNCLOSED))?;
    let benefits = service::benefits(tx, person.org_id, &[person.id], month)
        .await?
        .remove(&person.id)
        .unwrap_or_default();
    let notices = current_notices(tx, person.org_id, &[person.id], month)
        .await?
        .remove(&person.id)
        .unwrap_or_default();
    let tax_profile = if let Some(r) = &run {
        r.current_tax_profile(tx, person.id).await?
    } else {
        None
    };
    Ok(LockedInputs {
        run,
        closure,
        benefits,
        salary_basis,
        notices,
        tax_profile,
    })
}

async fn checked_run(
    tx: &mut Tx,
    actor: &Actor,
    person: &Staff,
    month: &str,
    expected: i64,
) -> Result<Run, ApiProblem> {
    let data = lock_inputs(tx, actor, person, month, Some(expected)).await?;
    let run = data
        .run
        .ok_or_else(|| conflict("급여를 계산하고 검토하세요."))?;
    let issue = service::draft_issue(
        &run,
        DraftCheck {
            person,
            closing_version: &data.closure.version,
            closed_at: data.closure.closed_at,
            benefits: &data.benefits,
            notices: &data.notices,
            salary_basis: &data.salary_basis,
            tax_profile: data.tax_profile.as_ref(),
        },
    )?;
    if let Some(issue) = issue {
        return Err(ApiProblem::conflict(issue, "CONFLICT"));
    }
    Ok(run)
}

fn posting_date(month: &str) -> Result<Date, ApiProblem> {
    parse_date(&month_end(&format!("{month}-01"))).ok_or_else(ApiProblem::internal)
}

async fn finalize(tx: &mut Tx, actor: &Actor, run: &Run) -> Result<(), ApiProblem> {
    let money = |amount: &str| amount.parse::<Money>().map_err(|_| ApiProblem::internal());
    let figures = &run.snapshot.figures;
    let lines = figures
        .amounts
        .iter()
        .map(|line| {
            Ok(PayrollPostingLine {
                kind: line.kind.clone(),
                amount: money(&line.amount)?,
                account_code: line.account_code.clone(),
            })
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    post_payroll_accrual(
        tx,
        actor,
        PayrollAccrual {
            details: PostingDetails {
                id: run.id,
                posting_date: posting_date(&run.month)?,
                description: format!("{} 급여 확정", run.month),
            },
            gross: money(&figures.gross)?,
            deduction: money(&figures.deductions)?,
            net: money(&figures.net)?,
            lines: Some(lines),
        },
    )
    .await?;
    sqlx::query!(
        "UPDATE payroll_runs SET finalized_at=date_trunc('milliseconds',$2::timestamptz),row_version=$3 WHERE id=$1",
        run.id,
        OffsetDateTime::now_utc(),
        version::next(run.row_version)?
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(())
}

fn employee_error(no: &str, mut problem: ApiProblem) -> ApiProblem {
    if problem.status != StatusCode::FORBIDDEN
        && problem.status.is_client_error()
        && problem.issues.is_none()
    {
        problem.message = format!("{no} / {}", problem.message);
    }
    problem
}

async fn batch_people(
    tx: &mut Tx,
    actor: &Actor,
    data: &FinalizePayrollBatch,
) -> Result<Vec<Staff>, ApiProblem> {
    let org = register_target(tx, actor, &data.org_id).await?;
    let numbers = data
        .rows
        .iter()
        .map(|row| row.employee_no.clone())
        .collect::<Vec<_>>();
    let people = sqlx::query_as!(
        Staff,
        r#"SELECT id,org_id,employee_no,name,monthly_salary::text AS "monthly_salary?",hire_date,retired_on
           FROM employees WHERE org_id=$1 AND deleted_at IS NULL AND employee_no=ANY($2::text[]) ORDER BY id FOR UPDATE"#,
        org.id,
        &numbers
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if people.len() != numbers.len() {
        return Err(ApiProblem::not_found("급여 처리 조직의 직원만 선택하세요."));
    }
    Ok(people)
}

async fn finalize_batch(
    tx: &mut Tx,
    actor: &Actor,
    people: &[Staff],
    data: &FinalizePayrollBatch,
) -> Result<Value, ApiProblem> {
    let versions = data
        .rows
        .iter()
        .map(|r| (r.employee_no.as_str(), r.row_version))
        .collect::<HashMap<_, _>>();
    let mut pending = Vec::with_capacity(people.len());
    for person in people {
        let no = person.employee_no.as_str();
        let run = checked_run(tx, actor, person, &data.month, versions[no])
            .await
            .map_err(|e| employee_error(no, e))?;
        pending.push((no, run));
    }
    assert_posting_open(tx, &[posting_date(&data.month)?]).await?;
    let mut ids = Vec::with_capacity(pending.len());
    for (no, run) in pending {
        finalize(tx, actor, &run)
            .await
            .map_err(|e| employee_error(no, e))?;
        ids.push(run.id.to_string());
    }
    let mut event = AuditEvent::new(actor, "payroll.finalizeBatch.rows", AuditOutcome::Success);
    event.subject_ids = ids.clone();
    event.changed_fields.push("payrollStatus".to_owned());
    audit::write(tx, event).await?;
    Ok(json!({"id":data.request_id,"finalizedIds":ids}))
}

async fn save_item(
    tx: &mut Tx,
    person: &Staff,
    input: &SavePayrollItem,
) -> Result<Value, ApiProblem> {
    let item = sqlx::query!(
        "SELECT id,row_version,account_code,non_taxable FROM payroll_items WHERE org_id=$1 AND code=$2 FOR UPDATE",
        person.org_id,
        input.code
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if item.as_ref().map(|i| i64::from(i.row_version)) != input.row_version {
        return Err(conflict(
            "급여 항목의 기준이 변경되었습니다. 다시 조회하세요.",
        ));
    }
    let account_code = input
        .account_code
        .clone()
        .unwrap_or_else(|| item.as_ref().and_then(|i| i.account_code.clone()));
    let non_taxable = input
        .non_taxable
        .clone()
        .unwrap_or_else(|| item.as_ref().and_then(|i| i.non_taxable.clone()));
    if non_taxable.is_some() && input.kind != "earning" {
        return Err(ApiProblem::invalid(
            "비과세 구분은 지급 항목에만 지정하세요.",
        ));
    }
    if let Some(code) = &account_code {
        let account = sqlx::query!(
            "SELECT active,type AS account_type FROM finance_accounts WHERE code=$1 FOR SHARE",
            code
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        let role = if input.kind == "earning" {
            PayrollJournalRole::Earning
        } else {
            PayrollJournalRole::Deduction
        };
        if code == PAYABLE_ACCOUNT
            || account.is_none_or(|a| {
                !a.active
                    || !PAYROLL_ACCOUNT_TYPES[role as usize].contains(&a.account_type.as_str())
            })
        {
            return Err(ApiProblem::invalid(
                "지급 항목은 사용 중인 비용 계정을, 공제 항목은 미지급급여(2200)가 아닌 사용 중인 부채/자산 계정을 지정하세요.",
            ));
        }
    }
    let id = if let Some(item) = item {
        sqlx::query!(
            "UPDATE payroll_items SET name=$2,kind=$3,enabled=$4,account_code=$5,non_taxable=$6,row_version=$7 WHERE id=$1",
            item.id,
            input.name,
            input.kind,
            input.enabled,
            account_code,
            non_taxable,
            version::next(item.row_version)?
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        item.id
    } else {
        sqlx::query_scalar!(
            "INSERT INTO payroll_items(org_id,code,name,kind,enabled,account_code,non_taxable)
             VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING id",
            person.org_id,
            input.code,
            input.name,
            input.kind,
            input.enabled,
            account_code,
            non_taxable
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("이미 등록된 급여 항목입니다. 다시 조회하세요."))?
    };
    Ok(json!({"id":id}))
}

async fn targets(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    cmd: &PayrollCommand,
) -> Result<Vec<Staff>, ApiProblem> {
    require_manager(session, actor, true)?;
    let no = match cmd {
        PayrollCommand::SaveInsuranceNotice(v) => &v.employee_no,
        PayrollCommand::SaveItem(v) => &v.employee_no,
        PayrollCommand::Calculate(v) => &v.employee_no,
        PayrollCommand::Finalize(v) => &v.employee_no,
        PayrollCommand::FinalizeBatch(data) => return batch_people(tx, actor, data).await,
    };
    Ok(vec![service::person(tx, actor, no, true).await?])
}

async fn apply(
    tx: &mut Tx,
    actor: &Actor,
    cmd: &PayrollCommand,
    people: &[Staff],
    manual: Option<WithholdingEvidence>,
) -> Result<Value, ApiProblem> {
    let person = people.first().ok_or_else(ApiProblem::internal)?;
    match cmd {
        PayrollCommand::SaveInsuranceNotice(data) => {
            save_notice(tx, actor.actor_id, person, data).await
        }
        PayrollCommand::SaveItem(data) => save_item(tx, person, data).await,
        PayrollCommand::Calculate(data) => {
            let locked = lock_inputs(tx, actor, person, &data.month, data.row_version).await?;
            calculate(tx, actor, person, data, locked, manual).await
        }
        PayrollCommand::Finalize(data) => {
            let run = checked_run(tx, actor, person, &data.month, data.row_version).await?;
            finalize(tx, actor, &run).await?;
            Ok(json!({"id":run.id}))
        }
        PayrollCommand::FinalizeBatch(data) => finalize_batch(tx, actor, people, data).await,
    }
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: PayrollCommand,
) -> Result<Value, ApiProblem> {
    let (operation, key, fields) = cmd.metadata();
    let cmd = &cmd;
    write::authorized_write(
        pool,
        session,
        policy,
        operation,
        &[],
        |mut tx, actor| async move {
            let people = match targets(&mut tx, session, &actor, cmd).await {
                Ok(people) => people,
                Err(e) => return (tx, Err(e)),
            };
            let (payload, manual) = match tax::hash_input(cmd) {
                Ok(result) => result,
                Err(e) => return (tx, Err(e)),
            };
            let actor = &actor;
            command::run(
                tx,
                actor,
                operation,
                key,
                &payload,
                fields,
                |mut tx| async move {
                    let result = apply(&mut tx, actor, cmd, &people, manual).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

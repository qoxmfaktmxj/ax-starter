//! 본인 명세와 관리자 급여 조회. 본인에게는 검증 근거와 내부 사유를 제공하지 않는다.
use super::{
    access::{forbidden, require_manager},
    dto::*,
    input,
    insurance::current_notices,
    pay_schedule::read_pay_date_suggestion,
    regime_basis::payroll_regime_basis,
    salary_basis::{self, PayrollSalaryBasis, SCOPE_ISSUE},
    service::{self, Run, Staff},
};
use crate::{
    policy,
    tax_profiles::{tax_profile_at, tax_profile_summary},
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    db::{self, Tx, db_error},
    http::search_param,
    time::business_date,
    validate::js_trim,
    write,
};
use ax_rules::{
    attendance::parse_date,
    day_work::{WorkDay, month_end},
};
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<PayrollView, ApiProblem> {
    let invalid = || ApiProblem::invalid("급여 귀속월과 조회 구분을 확인하세요.");
    let month = search_param(query, "month")
        .as_deref()
        .and_then(input::month)
        .ok_or_else(invalid)?;
    let own = match search_param(query, "mode").as_deref() {
        Some("self") => true,
        Some("manage") => false,
        _ => return Err(invalid()),
    };
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let result = if own {
        write::require_grant(session, &actor, Permission::PayrollSelf)?;
        let id = actor.employee_id.ok_or_else(forbidden)?;
        let run = sqlx::query_as!(
            Run,
            r#"SELECT id,org_id,month,row_version,finalized_at,snapshot AS "snapshot: Json<PayrollSnapshot>"
               FROM payroll_runs WHERE employee_id=$1 AND month=$2 AND finalized_at IS NOT NULL"#,
            id,
            month
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let profile = tax_profile_at(&mut tx, id, business_date(OffsetDateTime::now_utc())).await?;
        PayrollView::Own {
            statement: run.as_ref().map(Run::statement).map(Box::new),
            tax_profile: profile.as_ref().map(tax_profile_summary),
        }
    } else {
        require_manager(session, &actor, false)?;
        let no = search_param(query, "employeeNo");
        let no = no
            .as_deref()
            .map(js_trim)
            .filter(|s| (1..=20).contains(&s.chars().count()))
            .ok_or_else(|| ApiProblem::invalid("사번을 입력하세요."))?;
        let person = service::person(&mut tx, &actor, no, false).await?;
        PayrollView::Manage(Box::new(managed(&mut tx, &actor, person, &month).await?))
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

async fn managed(
    tx: &mut Tx,
    actor: &Actor,
    person: Staff,
    month: &str,
) -> Result<ManagedPayroll, ApiProblem> {
    let closure = sqlx::query_scalar!(
        r#"SELECT days AS "days: Json<Vec<WorkDay>>" FROM day_work_closures WHERE org_id=$1 AND employee_id=$2 AND month=$3"#,
        person.org_id,
        person.id,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let items = sqlx::query_as!(
        PayrollItem,
        "SELECT code,name,kind,enabled,row_version,account_code,non_taxable FROM payroll_items WHERE org_id=$1 ORDER BY code",
        person.org_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let run = sqlx::query_as!(
        Run,
        r#"SELECT id,org_id,month,row_version,finalized_at,snapshot AS "snapshot: Json<PayrollSnapshot>" FROM payroll_runs
           WHERE employee_id=$1 AND month=$2 AND (org_id=$3 OR ($4 AND finalized_at IS NOT NULL))"#,
        person.id,
        month,
        person.org_id,
        actor.data_scope == DataScope::All
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let run = run.as_ref();
    let snapshot = run.map(|r| &r.snapshot.0);
    let finalized = run.is_some_and(Run::finalized);
    let org = (actor.data_scope == DataScope::Org).then_some(person.org_id);
    let basis = if !finalized || org.is_some() {
        Some(salary_basis::read_basis(tx, &person, month, org).await?)
    } else {
        None
    };
    let after_retirement_month = person.after_retirement(month);
    if salary_basis::outside_scope(
        tx,
        org,
        basis.as_ref(),
        snapshot.and_then(|s| s.evidence.salary_basis_evidence.as_ref()),
    )
    .await?
    {
        return Ok(ManagedPayroll {
            employee_no: person.employee_no,
            employee_name: person.name,
            monthly_salary: None,
            salary_basis: Some(PayrollSalaryBasis::blocked(SCOPE_ISSUE)),
            evidence: PayrollEvidence::default(),
            suggested_pay_date: None,
            attendance_closed: false,
            after_retirement_month,
            statutory_verification: None,
            local_income_tax_evidence: None,
            tax_profile: None,
            insurance_notices: None,
            benefits: vec![],
            items: vec![],
            statement: None,
        });
    }
    service::audit_read(tx, actor, vec![person.id.to_string()]).await?;
    let suggested = read_pay_date_suggestion(tx, person.org_id, month).await?;
    let pay_date = snapshot
        .map(|s| s.pay_date.clone())
        .or_else(|| suggested.as_ref().map(|s| s.pay_date.clone()))
        .unwrap_or_else(|| month_end(&format!("{month}-01")));
    let profile = tax_profile_at(
        tx,
        person.id,
        parse_date(&pay_date).ok_or_else(ApiProblem::internal)?,
    )
    .await?
    .filter(|p| org.is_none_or(|org| p.org_id == org));
    let notices = current_notices(tx, person.org_id, &[person.id], month)
        .await?
        .remove(&person.id)
        .unwrap_or_default();
    let benefits = match snapshot {
        Some(s) if finalized => s.benefits.clone(),
        _ => service::benefits(tx, person.org_id, &[person.id], month)
            .await?
            .remove(&person.id)
            .unwrap_or_default(),
    };
    let monthly_salary = if org.is_some() {
        match &basis {
            Some(PayrollSalaryBasis::Available {
                status: "single",
                suggested_amount,
                ..
            }) => Some(suggested_amount.clone()),
            _ => None,
        }
    } else {
        person.monthly_salary
    };
    let evidence = match snapshot {
        Some(s) => s.evidence.clone(),
        None => PayrollEvidence {
            work_regimes: closure.as_ref().map(|c| payroll_regime_basis(&c.0)),
            ..Default::default()
        },
    };
    Ok(ManagedPayroll {
        employee_no: person.employee_no,
        employee_name: person.name,
        monthly_salary,
        salary_basis: if finalized { None } else { basis },
        evidence,
        suggested_pay_date: Some(suggested),
        attendance_closed: closure.is_some(),
        after_retirement_month,
        statutory_verification: snapshot.and_then(|s| s.statutory_verification.clone()),
        local_income_tax_evidence: snapshot.and_then(|s| s.local_income_tax_evidence.clone()),
        tax_profile: Some(profile.as_ref().map(tax_profile_summary)),
        insurance_notices: Some(notices),
        benefits,
        items,
        statement: run.map(Run::statement),
    })
}

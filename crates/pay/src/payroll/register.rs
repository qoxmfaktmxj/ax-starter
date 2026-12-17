//! 귀속월별 급여 대장. 전사 범위에서 이전 조직의 확정분도 조회한다.
use super::{
    access::{forbidden, require_manager, scoped_org},
    dto::*,
    input,
    insurance::current_notices,
    salary_basis::{self, PayrollSalaryBasis, SCOPE_ISSUE},
    service::{self, DraftCheck, RETIRED, Run, Staff, UNCLOSED},
};
use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    db::{self, Tx, db_error},
    http::search_params,
    validate::{Fields, js_number_value, parse_id},
    write,
};
use ax_rules::day_work::month_end;
use serde::Serialize;
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use uuid::Uuid;

#[derive(Debug, Serialize)]
pub struct RegisterOrg {
    pub id: Uuid,
    pub code: String,
    pub name: String,
}

pub async fn register_org(
    tx: &mut Tx,
    current: &Actor,
    org_id: Uuid,
) -> Result<RegisterOrg, ApiProblem> {
    if current.data_scope == DataScope::Org && current.org_id != Some(org_id) {
        return Err(forbidden());
    }
    sqlx::query_as!(
        RegisterOrg,
        "SELECT id,code,name FROM organizations WHERE id=$1",
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(|| ApiProblem::not_found("급여 처리 조직을 찾을 수 없습니다."))
}

// TS는 조직 범위일 때 원문 UUID도 세션의 문자열과 비교한다.
pub(super) async fn register_target(
    tx: &mut Tx,
    current: &Actor,
    raw: &str,
) -> Result<RegisterOrg, ApiProblem> {
    if current.data_scope == DataScope::Org
        && current.org_id.map(|id| id.to_string()).as_deref() != Some(raw)
    {
        return Err(forbidden());
    }
    register_org(tx, current, parse_id(raw)?).await
}

struct Filter {
    month: String,
    org_id: Option<String>,
    page: i64,
    closed_only: bool,
}
impl Filter {
    fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let obj = search_params(query);
        let mut f = Fields::new(&obj);
        let month = f.string("month").and_then(input::month);
        let org_id = f.optional_uuid("orgId");
        let page = if let Some(v) = obj.get("page") {
            f.checked_int("page", js_number_value(Some(v)), 1., Some(1000.))
        } else {
            Some(1)
        };
        let closed_only = if obj.contains_key("closedOnly") {
            f.one_of("closedOnly", &["0", "1"])
        } else {
            Some("0")
        };
        f.finish(|| {
            Some(Self {
                month: month?,
                org_id: org_id?,
                page: page?,
                closed_only: closed_only? == "1",
            })
        })
        .map_err(|_| ApiProblem::invalid("급여 귀속월과 조직을 확인하세요."))
    }
}

struct RegisterEntry {
    person: Staff,
    closure: Option<(String, OffsetDateTime)>,
    run: Option<Run>,
}

async fn people(
    tx: &mut Tx,
    org: Uuid,
    all: bool,
    filter: &Filter,
) -> Result<(Vec<RegisterEntry>, bool), ApiProblem> {
    let from = format!("{}-01", filter.month);
    let to = month_end(&from);
    let mut raw = sqlx::query!(
        r#"SELECT e.id,e.org_id,e.employee_no,e.name,e.monthly_salary::text AS "monthly_salary?",e.hire_date,e.retired_on,
                  c.version AS "version?",c.closed_at AS "closed_at?",r.id AS "run_id?",r.row_version AS "run_version?",
                  r.finalized_at AS "finalized_at?",r.snapshot AS "snapshot?: Json<PayrollSnapshot>"
           FROM employees e
           LEFT JOIN day_work_closures c ON c.employee_id=e.id AND c.org_id=$1 AND c.month=$2
           LEFT JOIN payroll_runs r ON r.employee_id=e.id AND r.org_id=$1 AND r.month=$2
           WHERE (e.org_id=$1 OR ($3 AND r.finalized_at IS NOT NULL)) AND e.deleted_at IS NULL
             AND ((e.hire_date<=$4::text::date AND (e.retired_on IS NULL OR e.retired_on>=$5::text::date)) OR r.org_id=$1)
             AND (NOT $6 OR c.closed_at IS NOT NULL)
           ORDER BY e.employee_no LIMIT 21 OFFSET $7"#,
        org,
        filter.month,
        all,
        to,
        from,
        filter.closed_only,
        (filter.page - 1) * 20
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next = raw.len() > 20;
    raw.truncate(20);
    let mut shown = Vec::with_capacity(raw.len());
    for r in raw {
        let person = Staff {
            id: r.id,
            org_id: r.org_id,
            employee_no: r.employee_no,
            name: r.name,
            monthly_salary: r.monthly_salary,
            hire_date: r.hire_date,
            retired_on: r.retired_on,
        };
        let run = if let Some(id) = r.run_id {
            Some(Run {
                id,
                org_id: org,
                month: filter.month.clone(),
                row_version: r.run_version.ok_or_else(ApiProblem::internal)?,
                finalized_at: r.finalized_at,
                snapshot: r.snapshot.ok_or_else(ApiProblem::internal)?,
            })
        } else {
            None
        };
        shown.push(RegisterEntry {
            person,
            run,
            closure: r.version.zip(r.closed_at),
        });
    }
    Ok((shown, has_next))
}

async fn row(
    tx: &mut Tx,
    entry: RegisterEntry,
    month: &str,
    scope: Option<Uuid>,
    benefits: &[PayrollBenefit],
    notices: &[PayrollInsuranceNotice],
) -> Result<PayrollRegisterRow, ApiProblem> {
    let RegisterEntry {
        person,
        run,
        closure,
    } = entry;
    let run = run.as_ref();
    let finalized = run.is_some_and(Run::finalized);
    let basis = if !finalized || scope.is_some() {
        Some(salary_basis::read_basis(tx, &person, month, scope).await?)
    } else {
        None
    };
    if salary_basis::outside_scope(
        tx,
        scope,
        basis.as_ref(),
        run.and_then(|r| r.snapshot.evidence.salary_basis_evidence.as_ref()),
    )
    .await?
    {
        return Ok(PayrollRegisterRow {
            employee_no: person.employee_no,
            employee_name: person.name,
            attendance_closed: false,
            status: "blocked".to_owned(),
            issue: Some(SCOPE_ISSUE.to_owned()),
            statement: None,
            statutory_verification: None,
            salary_basis: Some(PayrollSalaryBasis::blocked(SCOPE_ISSUE)),
            evidence: PayrollEvidence::default(),
        });
    }
    let (status, issue) = if finalized {
        ("finalized", None)
    } else if person.after_retirement(month) {
        ("blocked", Some(RETIRED.to_owned()))
    } else if let Some((version, closed_at)) = &closure {
        let current = basis.as_ref().ok_or_else(ApiProblem::internal)?;
        match run {
            None => match current {
                PayrollSalaryBasis::Blocked { reason, .. } => ("blocked", Some(reason.clone())),
                _ => ("uncalculated", None),
            },
            Some(run) => {
                let profile = run.current_tax_profile(tx, person.id).await?;
                let issue = service::draft_issue(
                    run,
                    DraftCheck {
                        person: &person,
                        closing_version: version,
                        closed_at: *closed_at,
                        benefits,
                        notices,
                        salary_basis: current,
                        tax_profile: profile.as_ref(),
                    },
                )?;
                (
                    if issue.is_some() { "stale" } else { "ready" },
                    issue.map(str::to_owned),
                )
            }
        }
    } else {
        ("blocked", Some(UNCLOSED.to_owned()))
    };
    Ok(PayrollRegisterRow {
        employee_no: person.employee_no,
        employee_name: person.name,
        attendance_closed: closure.is_some(),
        status: status.to_owned(),
        issue,
        statement: run.map(Run::statement),
        statutory_verification: run.and_then(|r| r.snapshot.statutory_verification.clone()),
        salary_basis: if finalized { None } else { basis },
        evidence: run.map(|r| r.snapshot.evidence.clone()).unwrap_or_default(),
    })
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<PayrollRegister, ApiProblem> {
    let filter = Filter::parse(query)?;
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    require_manager(session, &actor, false)?;
    let scope = scoped_org(&actor)?;
    let org = if let Some(id) = filter.org_id.as_deref() {
        Some(register_target(&mut tx, &actor, id).await?.id)
    } else {
        None
    };
    let organizations = sqlx::query_as!(
        PayrollOrganization,
        "SELECT id,name FROM organizations WHERE $1::uuid IS NULL OR id=$1 ORDER BY name,id",
        scope
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let mut result = PayrollRegister {
        organizations,
        rows: vec![],
        month: filter.month.clone(),
        org_id: filter.org_id.clone(),
        page: filter.page,
        has_next: false,
        finance_closed: false,
    };
    if let Some(org) = org {
        result.finance_closed = sqlx::query_scalar!(
            r#"SELECT closed_at IS NOT NULL AS "closed!" FROM finance_periods WHERE month=$1"#,
            filter.month
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .unwrap_or(false);
        let (shown, has_next) =
            people(&mut tx, org, actor.data_scope == DataScope::All, &filter).await?;
        result.has_next = has_next;
        let benefit_ids = shown
            .iter()
            .filter(|e| e.closure.is_some() && e.run.as_ref().is_some_and(|r| !r.finalized()))
            .map(|e| e.person.id)
            .collect::<Vec<_>>();
        let insurance_ids = shown
            .iter()
            .filter(|e| {
                e.run.as_ref().is_some_and(|r| {
                    !r.finalized()
                        && r.snapshot
                            .evidence
                            .insurance_evidence
                            .as_ref()
                            .is_some_and(|v| !v.is_empty())
                })
            })
            .map(|e| e.person.id)
            .collect::<Vec<_>>();
        let mut benefits = service::benefits(&mut tx, org, &benefit_ids, &filter.month).await?;
        let mut notices = current_notices(&mut tx, org, &insurance_ids, &filter.month).await?;
        let mut subjects = Vec::new();
        for entry in shown {
            let id = entry.person.id;
            subjects.push(id.to_string());
            let benefits = benefits.remove(&id).unwrap_or_default();
            let notices = notices.remove(&id).unwrap_or_default();
            result
                .rows
                .push(row(&mut tx, entry, &filter.month, scope, &benefits, &notices).await?);
        }
        service::audit_read(&mut tx, &actor, subjects).await?;
    }
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(result)
}

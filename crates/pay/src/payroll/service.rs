//! 급여 대상 사원과 계산 근거. 조회, 대장과 확정에서 같은 판정을 사용한다.
use super::{
    access::scoped_org, calculation::whole_won_salary, dto::*, profile::instant,
    salary_basis::PayrollSalaryBasis, withholding::source_for_date,
};
use crate::tax_profiles::{TaxProfile, tax_profile_at};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    time::iso_date,
};
use ax_rules::{attendance::parse_date, day_work::WorkDay};
use serde_json::json;
use sqlx::types::Json;
use std::collections::HashMap;
use time::{Date, OffsetDateTime};
use uuid::Uuid;

pub(super) const RETIRED: &str = "퇴직월 이후의 급여는 처리할 수 없습니다.";
pub(super) const UNCLOSED: &str = "해당 사원의 월 근태를 먼저 마감하세요.";

pub(super) fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PAYROLL_CONFLICT")
}

pub(super) struct Staff {
    pub id: Uuid,
    pub org_id: Uuid,
    pub employee_no: String,
    pub name: String,
    pub monthly_salary: Option<String>,
    pub hire_date: Date,
    pub retired_on: Option<Date>,
}
impl Staff {
    pub fn after_retirement(&self, month: &str) -> bool {
        self.retired_on.is_some_and(|d| month > &iso_date(d)[..7])
    }
}

pub(super) async fn person(
    tx: &mut Tx,
    actor: &Actor,
    employee_no: &str,
    writing: bool,
) -> Result<Staff, ApiProblem> {
    let org = scoped_org(actor)?;
    let row = if writing {
        sqlx::query_as!(
            Staff,
            r#"SELECT id,org_id,employee_no,name,monthly_salary::text AS "monthly_salary?",hire_date,retired_on FROM employees
               WHERE employee_no=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR org_id=$2) FOR UPDATE"#,
            employee_no,
            org
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Staff,
            r#"SELECT id,org_id,employee_no,name,monthly_salary::text AS "monthly_salary?",hire_date,retired_on FROM employees
               WHERE employee_no=$1 AND deleted_at IS NULL AND ($2::uuid IS NULL OR org_id=$2)"#,
            employee_no,
            org
        )
        .fetch_optional(&mut **tx)
        .await
    };
    row.map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::not_found("급여 처리 범위에 해당 사원이 없습니다."))
}

pub(super) struct Run {
    pub id: Uuid,
    pub org_id: Uuid,
    pub month: String,
    pub row_version: i32,
    pub finalized_at: Option<OffsetDateTime>,
    pub snapshot: Json<PayrollSnapshot>,
}

impl Run {
    pub fn finalized(&self) -> bool {
        self.finalized_at.is_some()
    }

    pub fn statement(&self) -> PayrollStatement {
        let s = &self.snapshot;
        PayrollStatement {
            employee_no: s.employee_no.clone(),
            employee_name: s.employee_name.clone(),
            pay_date: s.pay_date.clone(),
            attendance: s.attendance.clone(),
            figures: s.figures.clone(),
            month: self.month.clone(),
            status: if self.finalized() {
                "finalized"
            } else {
                "calculated"
            }
            .into(),
            row_version: self.row_version,
        }
    }

    pub async fn current_tax_profile(
        &self,
        tx: &mut Tx,
        id: Uuid,
    ) -> Result<Option<TaxProfile>, ApiProblem> {
        if !self.finalized()
            && self
                .snapshot
                .evidence
                .withholding_evidence
                .as_ref()
                .is_some_and(|w| w.tax_profile_id.is_some())
        {
            let day = parse_date(&self.snapshot.pay_date).ok_or_else(ApiProblem::internal)?;
            tax_profile_at(tx, id, day).await
        } else {
            Ok(None)
        }
    }
}

pub(super) struct Closure {
    pub version: String,
    pub closed_at: OffsetDateTime,
    pub days: Json<Vec<WorkDay>>,
}

pub(super) async fn benefits(
    tx: &mut Tx,
    org: Uuid,
    ids: &[Uuid],
    month: &str,
) -> Result<HashMap<Uuid, Vec<PayrollBenefit>>, ApiProblem> {
    let mut result = HashMap::<Uuid, Vec<PayrollBenefit>>::new();
    if ids.is_empty() {
        return Ok(result);
    }
    let rows = sqlx::query!(
        "SELECT id,employee_id,row_version,benefit_name,payroll_kind,approved_amount
         FROM benefit_requests WHERE employee_id=ANY($1) AND org_id=$2 AND status='APPROVED' AND payroll_month=$3 ORDER BY id",
        ids,
        org,
        month
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    for row in rows {
        let (Some(kind), Some(amount)) = (
            row.payroll_kind.filter(|k| !k.is_empty()),
            row.approved_amount,
        ) else {
            return Err(conflict("복리후생 급여 반영 내역을 확인하세요."));
        };
        result
            .entry(row.employee_id)
            .or_default()
            .push(PayrollBenefit {
                id: row.id.to_string(),
                row_version: row.row_version,
                name: row.benefit_name,
                kind,
                amount: amount.to_string(),
            });
    }
    Ok(result)
}

fn benefit_version(values: &[PayrollBenefit]) -> String {
    command::digest(&serde_json::Value::Array(
        values
            .iter()
            .map(|v| json!([v.id, v.row_version, v.name, v.kind, v.amount]))
            .collect(),
    ))
}

pub(super) async fn audit_read(
    tx: &mut Tx,
    actor: &Actor,
    ids: Vec<String>,
) -> Result<(), ApiProblem> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut event = AuditEvent::new(actor, "payroll.sensitive_read", AuditOutcome::Success);
    event.subject_ids = ids;
    audit::write(tx, event).await
}

pub(super) struct DraftCheck<'a> {
    pub person: &'a Staff,
    pub closing_version: &'a str,
    pub closed_at: OffsetDateTime,
    pub benefits: &'a [PayrollBenefit],
    pub notices: &'a [PayrollInsuranceNotice],
    pub salary_basis: &'a PayrollSalaryBasis,
    pub tax_profile: Option<&'a TaxProfile>,
}

pub(super) fn draft_issue(
    run: &Run,
    current: DraftCheck<'_>,
) -> Result<Option<&'static str>, ApiProblem> {
    let s = &run.snapshot;
    if s.statutory_verification
        .as_deref()
        .is_none_or(str::is_empty)
    {
        return Ok(Some("법정 공제 검증 근거를 입력하고 다시 계산하세요."));
    }
    if let Some(tax) = &s.evidence.withholding_evidence {
        if source_for_date(&s.pay_date).map(|(_, sha, _)| sha) != Some(tax.source_sha256.as_str()) {
            return Ok(Some(
                "간이세액표 버전이 변경되었습니다. 다시 조회하고 계산하세요.",
            ));
        }
        if let Some(id) = &tax.tax_profile_id
            && current.tax_profile.is_none_or(|p| {
                p.id.to_string() != *id || Some(p.row_version) != tax.tax_profile_row_version
            })
        {
            return Ok(Some("과세 프로필이 변경되었습니다. 다시 계산하세요."));
        }
    }
    if benefit_version(&s.benefits) != benefit_version(current.benefits) {
        return Ok(Some(
            "복리후생 급여 반영 내역이 변경되었습니다. 다시 계산하세요.",
        ));
    }
    if s.evidence
        .insurance_evidence
        .iter()
        .flatten()
        .any(|e| !current.notices.iter().any(|n| n.id == e.notice.id))
    {
        return Ok(Some("사회보험 고지가 변경되었습니다. 다시 계산하세요."));
    }
    let salary_changed = match &s.evidence.salary_basis_evidence {
        Some(e) => current.salary_basis.version() != Some(e.version.as_str()),
        None => {
            s.figures.amounts.first().map(|a| a.amount.as_str())
                != whole_won_salary(current.person.monthly_salary.as_deref())
        }
    };
    if s.attendance.version != current.closing_version
        || s.attendance.closed_at != instant(current.closed_at)?
        || salary_changed
    {
        return Ok(Some(
            "근태 마감 또는 월 기본급이 변경되었습니다. 다시 계산하세요.",
        ));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::Value;

    fn legacy() -> Value {
        json!({
            "employeeNo":"E1","employeeName":"합성 사원","payDate":"2026-03-25",
            "statutoryVerification":"내부 검토","attendance":{"version":"day-version","closedAt":"2026-03-01T00:00:00.123Z",
                "plannedMinutes":480,"workedMinutes":415},
            "amounts":[{"code":"BASE","name":"기본급","kind":"earning","amount":"3000000","reason":"기준 확인"}],
            "gross":"3000000","deductions":"0","net":"3000000"
        })
    }

    fn run(value: Value) -> Run {
        Run {
            id: Uuid::nil(),
            org_id: Uuid::nil(),
            month: "2026-03".into(),
            row_version: 2,
            finalized_at: Some(OffsetDateTime::UNIX_EPOCH),
            snapshot: Json(serde_json::from_value(value).unwrap()),
        }
    }

    #[test]
    fn legacy_statement_keeps_original_attendance_and_omits_internal_evidence() {
        let mut raw = legacy();
        let previous = run(raw.clone());
        assert!(previous.snapshot.benefits.is_empty());
        let statement = json!(previous.statement());
        assert_eq!(statement["attendance"], raw["attendance"]);
        assert_eq!(statement["amounts"], raw["amounts"]);
        raw["insuranceEvidence"] = json!([]);
        raw["workRegimes"] = json!([]);
        raw["salaryBasisEvidence"] =
            json!({"version":"v","segments":[],"baseAmount":"3000000","method":"single"});
        raw["withholdingEvidence"] = json!({"itemCode":"TAX","incomeTax":"0","rate":100,
            "effectiveFrom":"2026-03-01","sourceSha256":"original","sourceUrl":"private"});
        let current = run(raw);
        assert_eq!(json!(current.statement()), statement);
        assert_eq!(
            current
                .snapshot
                .evidence
                .withholding_evidence
                .as_ref()
                .unwrap()
                .source_sha256,
            "original"
        );
        for key in [
            "salaryBasisEvidence",
            "workRegimes",
            "insuranceEvidence",
            "statutoryVerification",
            "withholdingEvidence",
            "benefits",
        ] {
            assert!(statement.get(key).is_none(), "{key}");
        }
    }

    #[test]
    fn legacy_salary_and_millisecond_closure_are_checked() {
        let mut run = run(legacy());
        run.finalized_at = None;
        let person = Staff {
            id: Uuid::nil(),
            org_id: Uuid::nil(),
            employee_no: "E1".into(),
            name: "합성 사원".into(),
            monthly_salary: Some("3000000.00".into()),
            hire_date: time::macros::date!(2025 - 01 - 01),
            retired_on: None,
        };
        let salary_basis = PayrollSalaryBasis::blocked("이전 계산 기준");
        let check = |millis: i64| DraftCheck {
            person: &person,
            closing_version: "day-version",
            closed_at: time::macros::datetime!(2026-03-01 00:00 UTC)
                + time::Duration::milliseconds(millis),
            benefits: &[],
            notices: &[],
            salary_basis: &salary_basis,
            tax_profile: None,
        };
        assert_eq!(draft_issue(&run, check(123)).unwrap(), None);
        assert!(draft_issue(&run, check(124)).unwrap().is_some());
        run.snapshot.figures.amounts[0].amount = "3000001".to_owned();
        assert!(draft_issue(&run, check(123)).unwrap().is_some());
    }
}

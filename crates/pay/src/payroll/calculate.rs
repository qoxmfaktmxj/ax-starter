//! 급여 계산 시 적용한 과세 프로필, 공제 근거, 계정과 근태 요약을 함께 저장한다.
use super::{
    amounts::{calculate_amounts, won},
    dto::*,
    input::{CalculatePayroll, InsuranceSelection, PayrollAmount, PayrollWithholding},
    profile::instant,
    regime_basis::payroll_regime_basis,
    salary_basis::verify_salary_basis,
    service::{Staff, conflict},
    tax,
    write::LockedInputs,
};
use crate::tax_profiles::{TAX_PROFILE_SCOPE_ISSUE, tax_profile_at};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    db::{Tx, db_error},
    time::{app_today, iso_date},
    version,
};
use ax_rules::{
    attendance::parse_date,
    day_work::totals,
    payroll_tax::{
        DEDUCTION_ACCOUNT, EARNING_ACCOUNT, LOCAL_INCOME_TAX_ACCOUNT, PayrollTaxLine,
        non_taxable_amount, payroll_journal_lines,
    },
};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn insurance_lines(
    selections: &[InsuranceSelection],
    notices: &[PayrollInsuranceNotice],
    items: &[PayrollItem],
    tax_code: Option<&str>,
    local_code: Option<&str>,
    data: &CalculatePayroll,
) -> Result<(Vec<PayrollInsuranceEvidence>, Vec<PayrollAmount>), ApiProblem> {
    let mut used_codes = data
        .amounts
        .iter()
        .map(|line| line.code.as_str())
        .collect::<HashSet<_>>();
    if let Some(code) = tax_code {
        used_codes.insert(code);
    }
    if let Some(code) = local_code {
        used_codes.insert(code);
    }
    let mut evidence = Vec::new();
    let mut applied = HashSet::new();
    let statutory = |code: &str| {
        items
            .iter()
            .any(|i| i.code == code && i.kind == "statutoryDeduction")
    };
    let mut amounts = Vec::new();
    for selected in selections {
        let notice = notices
            .iter()
            .find(|n| n.id == selected.notice_id)
            .ok_or_else(|| {
                conflict("현재 사회보험 고지가 변경되었습니다. 다시 조회하고 계산하세요.")
            })?;
        if !applied.insert(&selected.notice_id)
            || !used_codes.insert(&selected.item_code)
            || !statutory(&selected.item_code)
        {
            return Err(ApiProblem::invalid(
                "보험 고지는 사용 중인 공제 항목에 중복 없이 반영하세요.",
            ));
        }
        let item_code = selected.item_code.clone();
        if notice.total_amount != "0" {
            amounts.push(PayrollAmount {
                code: item_code.clone(),
                amount: notice.total_amount.clone(),
                reason: "사회보험 고지 반영".into(),
            });
        }
        evidence.push(PayrollInsuranceEvidence {
            item_code,
            notice: notice.clone(),
        });
    }
    let manual_statutory = data.amounts.iter().any(|v| statutory(&v.code));
    if ((tax_code.is_none() && evidence.is_empty()) || manual_statutory)
        && data.statutory_verification.is_empty()
    {
        return Err(ApiProblem::invalid(
            "수기 법정 공제 검증 근거를 입력하세요.",
        ));
    }
    Ok((evidence, amounts))
}

fn tax_lines(
    amounts: &[PayrollLine],
    catalog: &HashMap<&str, &PayrollItem>,
) -> Vec<PayrollTaxLine> {
    amounts
        .iter()
        .map(|a| PayrollTaxLine {
            kind: a.kind.clone(),
            amount: a.amount.clone(),
            account_code: a.account_code.clone(),
            non_taxable: catalog
                .get(a.code.as_str())
                .and_then(|item| item.non_taxable.clone()),
        })
        .collect()
}

pub(super) async fn calculate(
    tx: &mut Tx,
    actor: &Actor,
    person: &Staff,
    data: &CalculatePayroll,
    inputs: LockedInputs,
    mut withholding: Option<WithholdingEvidence>,
) -> Result<Value, ApiProblem> {
    let month = data.month.as_str();
    if month < &iso_date(person.hire_date)[..7]
        || month > &app_today()[..7]
        || data.pay_date < format!("{month}-01")
    {
        return Err(ApiProblem::invalid(
            "입사월부터 현재월 사이의 귀속월과 귀속월 이후의 지급일을 입력하세요.",
        ));
    }
    let salary = verify_salary_basis(
        inputs.salary_basis,
        data.salary_basis_version.as_deref(),
        data.salary_proration.as_ref(),
    )?;
    let items = sqlx::query_as!(
        PayrollItem,
        "SELECT code,name,kind,enabled,row_version,account_code,non_taxable FROM payroll_items WHERE org_id=$1 AND enabled FOR SHARE",
        person.org_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let catalog = items
        .iter()
        .map(|i| (i.code.as_str(), i))
        .collect::<HashMap<_, _>>();
    let (tax_code, local_code, from_profile) = match &data.withholding {
        Some(PayrollWithholding::Manual(v)) => (
            Some(v.item_code.as_str()),
            v.local_tax_item_code.as_deref(),
            false,
        ),
        Some(PayrollWithholding::Profile {
            item_code,
            local_tax_item_code,
            ..
        }) => (
            Some(item_code.as_str()),
            Some(local_tax_item_code.as_str()),
            true,
        ),
        None => (None, None, false),
    };
    let valid_tax = |code: &str| {
        catalog
            .get(code)
            .is_some_and(|i| i.kind == "statutoryDeduction")
            && !data.amounts.iter().any(|v| v.code == code)
    };
    if let Some(code) = tax_code
        && (!valid_tax(code) || local_code.is_some_and(|local| local == code || !valid_tax(local)))
    {
        return Err(ApiProblem::invalid(
            "사용 중인 소득세와 지방소득세 항목을 서로 다르게 지정하고 같은 항목의 수기 금액을 제거하세요.",
        ));
    }
    let day = parse_date(&data.pay_date).ok_or_else(ApiProblem::internal)?;
    let found = tax_profile_at(tx, person.id, day).await?;
    let outside = actor.data_scope == DataScope::Org
        && found.as_ref().is_some_and(|p| p.org_id != person.org_id);
    if from_profile && outside {
        return Err(ApiProblem::conflict(TAX_PROFILE_SCOPE_ISSUE, "CONFLICT"));
    }
    let profile = found.filter(|_| !outside);
    if from_profile && profile.is_none() {
        return Err(conflict(
            "지급일에 효력이 있는 과세 프로필이 없습니다. 과세 프로필을 등록하거나 간이세액을 직접 조회하세요.",
        ));
    }
    if let (Some(PayrollWithholding::Manual(selected)), Some(profile)) =
        (&data.withholding, &profile)
    {
        let m = &selected.inputs;
        if (m.family_count != profile.family_count
            || m.eligible_children != profile.eligible_children
            || m.rate != profile.rate)
            && selected.override_reason.is_none()
        {
            return Err(ApiProblem::invalid(
                "과세 프로필과 다른 공제대상가족 수, 자녀 수, 원천징수 비율로 계산하려면 변경 사유를 입력하세요.",
            ));
        }
        if let Some(w) = &mut withholding {
            w.tax_profile_id = Some(profile.id.to_string());
            w.tax_profile_row_version = Some(profile.row_version);
        }
    }
    let (insurance, insurance_amounts) = insurance_lines(
        data.insurance.as_deref().unwrap_or_default(),
        &inputs.notices,
        &items,
        tax_code,
        local_code,
        data,
    )?;
    let base_reason = if salary.method == "single" {
        "적용일 기준 월 기본급"
    } else {
        "확인한 월중 기본급"
    };
    let calculate = |lines: &[PayrollAmount]| {
        calculate_amounts(
            Some(&salary.base_amount),
            lines,
            &items,
            &inputs.benefits,
            base_reason,
        )
    };
    if let (true, Some(profile), Some(code)) = (from_profile, &profile, tax_code) {
        let mut lines = data.amounts.clone();
        lines.extend_from_slice(&insurance_amounts);
        let draft = calculate(&lines)?;
        let exempt = non_taxable_amount(&tax_lines(&draft.amounts, &catalog), profile.meal_exempt)
            .map_err(|_| ApiProblem::internal())?;
        let taxable = (won(&draft.gross)? - won(&exempt)?).to_string();
        withholding = Some(tax::profile_quote(data, profile, code, taxable, exempt)?);
    }
    let local = withholding
        .as_ref()
        .zip(local_code)
        .map(|(w, code)| tax::local_quote(w, code))
        .transpose()?;
    let mut lines = data.amounts.clone();
    if let Some(w) = &withholding
        && w.income_tax != "0"
    {
        let reason = if from_profile {
            "과세 프로필 기준 국세청 근로소득 간이세액표"
        } else {
            "국세청 근로소득 간이세액표"
        };
        lines.push(PayrollAmount {
            code: w.item_code.clone(),
            amount: w.income_tax.clone(),
            reason: reason.to_owned(),
        });
    }
    if let Some(l) = &local
        && l.amount != "0"
    {
        lines.push(PayrollAmount {
            code: l.item_code.clone(),
            amount: l.amount.clone(),
            reason: "지방소득세 특별징수(소득세의 10%)".to_owned(),
        });
    }
    lines.extend(insurance_amounts);
    let mut figures = calculate(&lines)?;
    for line in &mut figures.amounts {
        let fallback = if local_code == Some(line.code.as_str()) {
            LOCAL_INCOME_TAX_ACCOUNT
        } else if line.kind == "earning" {
            EARNING_ACCOUNT
        } else {
            DEDUCTION_ACCOUNT
        };
        line.account_code = Some(
            catalog
                .get(line.code.as_str())
                .and_then(|i| i.account_code.as_deref())
                .unwrap_or(fallback)
                .to_owned(),
        );
    }
    payroll_journal_lines(&tax_lines(&figures.amounts, &catalog), &figures.net)
        .map_err(|_| ApiProblem::invalid("급여 항목의 계정 매핑을 확인하세요."))?;
    if let Some(PayrollWithholding::Manual(m)) = &data.withholding
        && won(&m.inputs.taxable_monthly)? > won(&figures.gross)?
    {
        return Err(ApiProblem::invalid(
            "과세 월급은 해당 급여의 지급 합계 이하여야 합니다.",
        ));
    }
    let verification = if !data.statutory_verification.is_empty() {
        data.statutory_verification.clone()
    } else if tax_code.is_some() {
        "국세청 근로소득 간이세액표".into()
    } else {
        "사회보험 고지 반영".into()
    };
    let closure = inputs.closure;
    let monthly = totals(&closure.days.0);
    let snapshot = PayrollSnapshot {
        employee_no: person.employee_no.clone(),
        employee_name: person.name.clone(),
        pay_date: data.pay_date.clone(),
        statutory_verification: Some(verification),
        evidence: PayrollEvidence {
            salary_basis_evidence: Some(salary),
            withholding_evidence: withholding,
            insurance_evidence: (!insurance.is_empty()).then_some(insurance),
            work_regimes: Some(payroll_regime_basis(&closure.days.0)),
        },
        local_income_tax_evidence: local,
        benefits: inputs.benefits,
        attendance: PayrollAttendance {
            version: closure.version,
            closed_at: instant(closure.closed_at)?,
            planned_minutes: monthly.planned,
            worked_minutes: monthly.worked,
            night_worked_minutes: monthly.night_worked_minutes,
            calendar_worked_minutes: monthly.calendar_worked_minutes,
            calendar_night_worked_minutes: monthly.calendar_night_worked_minutes,
        },
        figures,
    };
    let id: Uuid = if let Some(run) = inputs.run {
        sqlx::query!(
            "UPDATE payroll_runs SET snapshot=$2,row_version=$3 WHERE id=$1",
            run.id,
            json!(snapshot),
            version::next(run.row_version)?
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        run.id
    } else {
        sqlx::query_scalar!(
            "INSERT INTO payroll_runs(employee_id,org_id,month,snapshot) VALUES ($1,$2,$3,$4) RETURNING id",
            person.id,
            person.org_id,
            month,
            json!(snapshot)
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
    };
    Ok(json!({"id":id}))
}

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    time::server_time,
    validate::parse_id,
    version, write,
};
use ax_rules::severance::{
    SeveranceEvidence, SeveranceWindow, calculate_severance, derive_severance_window, won,
};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use std::collections::{BTreeMap, HashSet};
use time::OffsetDateTime;
use unicode_normalization::UnicodeNormalization;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    conflict,
    dto::{SeveranceAction, SeveranceCommand},
    settlement, stale, timestamp,
};
use crate::payroll::access::require_manager;

pub(super) fn authorize(session: &Actor, actor: &Actor, writing: bool) -> Result<(), ApiProblem> {
    if session.data_scope != DataScope::All
        || actor.data_scope != DataScope::All
        || !write::has(session, actor, Permission::RetirementManage)
    {
        return Err(ApiProblem::forbidden(
            "전사 퇴직 처리와 급여 관리 권한이 필요합니다.",
        ));
    }
    require_manager(session, actor, writing)
}

pub(super) fn missing() -> ApiProblem {
    ApiProblem::not_found("확정된 퇴직 처리 건을 찾을 수 없습니다.")
}

// sourceVersion에 사용하므로 조회 열과 객체 필드 순서를 유지한다.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Retirement {
    id: Uuid,
    employee_id: Uuid,
    pub retired_on: String,
    row_version: i32,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Person {
    pub id: Uuid,
    pub hire_date: String,
    retired_on: Option<String>,
    status: String,
}

pub(super) async fn employment(
    tx: &mut Tx,
    case_id: Uuid,
    writing: bool,
) -> Result<(Retirement, Person), ApiProblem> {
    let retirement = if writing {
        sqlx::query_as!(
            Retirement,
            r#"SELECT id,employee_id,retirement_date::text AS "retired_on!",row_version
            FROM retirement_cases WHERE id=$1 AND status='CONFIRMED' FOR SHARE"#,
            case_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Retirement,
            r#"SELECT id,employee_id,retirement_date::text AS "retired_on!",row_version
            FROM retirement_cases WHERE id=$1 AND status='CONFIRMED'"#,
            case_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let person = if writing {
        sqlx::query_as!(
            Person,
            r#"SELECT id,hire_date::text AS "hire_date!",retired_on::text AS retired_on,status
            FROM employees WHERE id=$1 AND deleted_at IS NULL FOR UPDATE"#,
            retirement.employee_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Person,
            r#"SELECT id,hire_date::text AS "hire_date!",retired_on::text AS retired_on,status
            FROM employees WHERE id=$1 AND deleted_at IS NULL"#,
            retirement.employee_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))?
    .filter(|p| p.status == "RETIRED" && p.retired_on.as_ref() == Some(&retirement.retired_on))
    .ok_or_else(|| conflict("퇴직 처리와 사원 원장의 퇴직일을 다시 확인하세요."))?;
    Ok((retirement, person))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Origin {
    id: Uuid,
    month: String,
    row_version: i32,
    gross: Option<String>,
    finalized_at: String,
}

#[derive(Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SeverancePayrollOrigin {
    id: Uuid,
    month: String,
    #[schema(required)]
    gross: Option<String>,
    #[schema(format=DateTime)]
    finalized_at: String,
}

pub(super) async fn origins(
    tx: &mut Tx,
    employee: Uuid,
    window: Option<&SeveranceWindow>,
) -> Result<Vec<Origin>, ApiProblem> {
    let Some(window) = window else {
        return Ok(vec![]);
    };
    let rows = sqlx::query!(
        r#"SELECT id,month,row_version,snapshot->>'gross' AS "gross?",finalized_at AS "finalized_at!"
           FROM payroll_runs WHERE employee_id=$1 AND finalized_at IS NOT NULL AND month BETWEEN $2 AND $3 ORDER BY month"#,
        employee,
        &window.period_start[..7],
        &window.period_end[..7]
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    rows.into_iter()
        .map(|r| {
            Ok(Origin {
                id: r.id,
                month: r.month,
                row_version: r.row_version,
                gross: r.gross,
                finalized_at: timestamp(r.finalized_at)?,
            })
        })
        .collect()
}

pub(super) fn public_origins(rows: Vec<Origin>) -> Vec<SeverancePayrollOrigin> {
    rows.into_iter()
        .map(|r| SeverancePayrollOrigin {
            id: r.id,
            month: r.month,
            gross: r.gross,
            finalized_at: r.finalized_at,
        })
        .collect()
}

fn calculate_draft(
    retirement: &Retirement,
    person: &Person,
    evidence: &SeveranceEvidence,
    payroll: Vec<Origin>,
) -> Result<Value, ApiProblem> {
    let mut refs = HashSet::new();
    let mut claim = |reference: &str| -> Result<(), ApiProblem> {
        if !refs.insert(reference.nfkc().collect::<String>().to_lowercase()) {
            return Err(ApiProblem::invalid(
                "임금과 안분 항목의 같은 원천 근거를 중복 사용할 수 없습니다.",
            ));
        }
        Ok(())
    };
    let mut used = HashSet::new();
    let mut facts = evidence.clone();
    for wage in &mut facts.wage_periods {
        claim(&wage.evidence_ref)?;
        let source = wage.source.take();
        if source.as_deref() == Some("DIRECT") {
            continue;
        }
        let id = wage
            .payroll_run_id
            .take()
            .ok_or_else(ApiProblem::internal)?;
        // 누락한 총지급액은 원천 버전에 null로 남기고 실제로 안분하는 행만 검증한다.
        let (run, gross) = payroll
            .iter()
            .find(|r| r.id.to_string() == id)
            .and_then(|r| r.gross.as_deref().map(|gross| (r, gross)))
            .filter(|(r, gross)| {
                !gross.is_empty()
                    && gross.bytes().all(|b| b.is_ascii_digit())
                    && wage.from.get(..7) == Some(r.month.as_str())
                    && wage.to.get(..7) == Some(r.month.as_str())
            })
            .ok_or_else(|| {
                ApiProblem::invalid("해당 사원의 확정 급여와 같은 귀속 월을 선택하세요.")
            })?;
        if !used.insert(run.id) {
            return Err(ApiProblem::invalid(
                "같은 확정 급여를 중복 사용할 수 없습니다.",
            ));
        }
        let amount = won(&wage.amount).ok_or_else(ApiProblem::internal)?;
        if gross.parse::<i128>().is_ok_and(|gross| amount > gross) {
            return Err(ApiProblem::invalid(
                "안분한 임금은 원천 확정 급여의 총지급액을 초과할 수 없습니다.",
            ));
        }
        if let Some(unpaid) = wage.unpaid_wage.take() {
            claim(&unpaid.evidence_ref)?;
            wage.amount =
                (amount + won(&unpaid.amount).ok_or_else(ApiProblem::internal)?).to_string();
        }
    }
    for row in [&evidence.bonus, &evidence.annual_leave_allowance]
        .into_iter()
        .flatten()
    {
        if row.amount != "0" {
            claim(&row.evidence_ref)?;
        }
    }
    let result = calculate_severance(&person.hire_date, &retirement.retired_on, &facts);
    let mut basis =
        json!({"retirement":retirement,"person":person,"payroll":payroll,"result":result});
    if let Some(exclusions) = &evidence.service_exclusions {
        // TS는 각 행을 키 순으로 정렬한 [키, 값] 배열로 변환한다.
        let sorted: Vec<_> = exclusions
            .iter()
            .map(|row| {
                let value = json!(row);
                let fields: BTreeMap<_, _> = value.as_object().into_iter().flatten().collect();
                json!(fields.into_iter().collect::<Vec<_>>())
            })
            .collect();
        basis["serviceExclusions"] = Value::Array(sorted);
    }
    Ok(
        json!({"evidence":evidence,"result":result,"hireDate":person.hire_date,"retiredOn":retirement.retired_on,
        "sourceVersion":command::digest(&basis),"payrollOrigins":public_origins(payroll)}),
    )
}

pub(super) struct Stored {
    pub id: Uuid,
    pub row_version: i32,
    pub snapshot: Value,
    pub finalized_at: Option<OffsetDateTime>,
    pub settled_at: Option<OffsetDateTime>,
    pub settlement: Option<Value>,
}

pub(super) async fn stored(
    tx: &mut Tx,
    id: Uuid,
    writing: bool,
) -> Result<Option<Stored>, ApiProblem> {
    if writing {
        sqlx::query_as!(
            Stored,
            "SELECT id,row_version,snapshot,finalized_at,settled_at,settlement FROM severance_cases WHERE case_id=$1 FOR UPDATE",
            id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Stored,
            "SELECT id,row_version,snapshot,finalized_at,settled_at,settlement FROM severance_cases WHERE case_id=$1",
            id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|e| db_error(&e))
}

async fn apply(tx: &mut Tx, actor: &Actor, cmd: &SeveranceCommand) -> Result<Value, ApiProblem> {
    let id = parse_id(&cmd.case_id)?;
    let expected = match &cmd.action {
        SeveranceAction::Settle {
            row_version,
            payout,
            ..
        } => return settlement::settle(tx, actor, id, *row_version, payout).await,
        SeveranceAction::Calculate { row_version, .. } => *row_version,
        SeveranceAction::Finalize { row_version, .. } => Some(*row_version),
    };
    let (retirement, person) = employment(tx, id, true).await?;
    let draft = stored(tx, id, true).await?;
    if draft.as_ref().is_some_and(|d| d.finalized_at.is_some()) {
        return Err(conflict("이미 확정한 퇴직금은 변경할 수 없습니다."));
    }
    if draft.as_ref().map(|d| i64::from(d.row_version)) != expected {
        return Err(stale());
    }
    let window = derive_severance_window(&retirement.retired_on);
    let payroll = origins(tx, person.id, window.as_ref()).await?;
    let now = server_time(tx).await?;
    let SeveranceAction::Calculate { evidence, .. } = &cmd.action else {
        let row = draft
            .filter(|d| d.snapshot["result"]["status"] == "CALCULATED")
            .ok_or_else(|| ApiProblem::invalid("산정 조건과 근거를 확인하고 계산을 완료하세요."))?;
        let changed = || conflict("퇴직금 원천이 변경되었습니다. 다시 산정하세요.");
        let evidence =
            SeveranceEvidence::deserialize(&row.snapshot["evidence"]).map_err(|_| changed())?;
        let latest = calculate_draft(&retirement, &person, &evidence, payroll).map_err(|err| {
            if err.status == StatusCode::UNPROCESSABLE_ENTITY {
                changed()
            } else {
                err
            }
        })?;
        if latest["sourceVersion"] != row.snapshot["sourceVersion"] {
            return Err(changed());
        }
        let next = version::next(row.row_version)?;
        sqlx::query!(
            "UPDATE severance_cases SET finalized_by=$2,finalized_at=$3,row_version=$4 WHERE id=$1",
            row.id,
            actor.actor_id,
            now,
            next
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        return Ok(json!({"id":row.id,"rowVersion":next}));
    };
    let snapshot = calculate_draft(&retirement, &person, evidence, payroll)?;
    let (id, row_version) = if let Some(row) = draft {
        let saved = sqlx::query!(
            "UPDATE severance_cases SET snapshot=$2,updated_by=$3,updated_at=$4,row_version=$5
            WHERE id=$1 RETURNING id,row_version",
            row.id,
            snapshot,
            actor.actor_id,
            now,
            version::next(row.row_version)?
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
        (saved.id, saved.row_version)
    } else {
        let saved = sqlx::query!(
            "INSERT INTO severance_cases(case_id,employee_id,snapshot,updated_by,updated_at)
            VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id,row_version",
            id,
            person.id,
            snapshot,
            actor.actor_id,
            now
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| conflict("해당 근로자의 퇴직금 초안이 이미 있습니다."))?;
        (saved.id, saved.row_version)
    };
    Ok(json!({"id":id,"rowVersion":row_version}))
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    cmd: SeveranceCommand,
) -> Result<Value, ApiProblem> {
    let (op, fields) = cmd.audit();
    let payload = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        crate::policy,
        op,
        &[],
        |tx, actor| async move {
            if let Err(e) = authorize(session, &actor, true) {
                return (tx, Err(e));
            }
            let input = &cmd;
            let current = &actor;
            command::run(
                tx,
                &actor,
                op,
                &cmd.request_id,
                &payload,
                fields,
                |mut tx| async move {
                    let result = apply(&mut tx, current, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn hr() -> Actor {
        Actor {
            actor_id: Uuid::new_v4(),
            user_id: "hr".into(),
            session_id: "test".into(),
            role_code: "HR_ADMIN".into(),
            permissions: crate::policy("HR_ADMIN"),
            data_scope: DataScope::All,
            org_id: None,
            employee_id: None,
            authz_version: 1,
            correlation_id: Uuid::new_v4(),
        }
    }

    #[test]
    fn salary_field_and_company_scope_are_required_on_both_sides() {
        let admin = hr();
        for writing in [false, true] {
            assert!(authorize(&admin, &admin, writing).is_ok());
            let mut no_salary = admin.clone();
            no_salary.role_code = "ORG_MANAGER".into();
            let mut org_only = admin.clone();
            org_only.data_scope = DataScope::Org;
            let mut without_retirement = admin.clone();
            without_retirement
                .permissions
                .remove(&Permission::RetirementManage);
            let mut without_payroll = admin.clone();
            without_payroll
                .permissions
                .remove(&Permission::PayrollManage);
            for limited in [&no_salary, &org_only, &without_retirement, &without_payroll] {
                assert_eq!(authorize(limited, &admin, writing).unwrap_err().status, 403);
                assert_eq!(authorize(&admin, limited, writing).unwrap_err().status, 403);
            }
        }
    }

    #[test]
    fn source_version_matches_ts_with_payroll_and_sorted_exclusions() {
        let id = Uuid::parse_str("a0000000-0000-4000-8000-000000000001").unwrap();
        let person = Person {
            id,
            hire_date: "2023-01-01".into(),
            retired_on: Some("2026-03-31".into()),
            status: "RETIRED".into(),
        };
        let retirement = Retirement {
            id,
            employee_id: id,
            retired_on: "2026-03-31".into(),
            row_version: 2,
        };
        let payroll = vec![Origin {
            id,
            month: "2026-03".into(),
            row_version: 2,
            gross: Some("3000000".into()),
            finalized_at: "2026-04-01T03:04:05.678Z".into(),
        }];
        let evidence: SeveranceEvidence = serde_json::from_value(json!({
            "plan":"STATUTORY","continuityConfirmed":true,"serviceEvidenceRef":"서비스","scheduledMinutes4Weeks":9600,
            "stableWorkingHours":true,
            "serviceExclusions":[{"from":"2024-01-10","to":"2024-01-14","reason":"AGREED_PERSONAL_LEAVE",
                "basis":"COLLECTIVE_AGREEMENT","protectedPeriodExcluded":false,"evidenceRef":"휴직"}],
            "wagePeriods":[
                {"from":"2026-01-01","to":"2026-02-28","amount":"6000000","evidenceRef":"A","source":"DIRECT"},
                {"from":"2026-03-01","to":"2026-03-31","amount":"2999000","evidenceRef":"B","source":"PAYROLL",
                 "payrollRunId":id,"unpaidWage":{"amount":"1000","evidenceRef":"추가"}}
            ],
            "excludedPeriods":[],"bonus":{"amount":"0","evidenceRef":"C"},
            "annualLeaveAllowance":{"amount":"0","evidenceRef":"D"},"ordinaryDailyWage":{"amount":"1000","evidenceRef":"E"}
        }))
        .unwrap();
        let snapshot = calculate_draft(&retirement, &person, &evidence, payroll).unwrap();
        assert_eq!(snapshot["result"]["grossWon"], "9706850");
        assert_eq!(
            snapshot["sourceVersion"],
            "e83336c71e2494067daa1b9a728eed51c2280450eb5ee32f04921db0454c90e4"
        );
    }

    #[test]
    fn missing_gross_stays_null_in_the_signature_for_direct_wages() {
        let id = Uuid::new_v4();
        let person = Person {
            id,
            hire_date: "2023-01-01".into(),
            retired_on: Some("2026-03-31".into()),
            status: "RETIRED".into(),
        };
        let retirement = Retirement {
            id: Uuid::new_v4(),
            employee_id: id,
            retired_on: "2026-03-31".into(),
            row_version: 2,
        };
        let run_id = Uuid::new_v4();
        let payroll = |gross| {
            vec![Origin {
                id: run_id,
                month: "2026-03".into(),
                row_version: 1,
                gross,
                finalized_at: "2026-04-01T03:04:05.678Z".into(),
            }]
        };
        let evidence: SeveranceEvidence = serde_json::from_value(json!({
            "plan":"STATUTORY","continuityConfirmed":true,"serviceEvidenceRef":"근속","scheduledMinutes4Weeks":9600,
            "stableWorkingHours":true,
            "wagePeriods":[{"from":"2026-01-01","to":"2026-03-31","amount":"9000000","evidenceRef":"직접","source":"DIRECT"}],
            "excludedPeriods":[],"bonus":{"amount":"0","evidenceRef":"상여"},
            "annualLeaveAllowance":{"amount":"0","evidenceRef":"연차"},"ordinaryDailyWage":{"amount":"1000","evidenceRef":"통상임금"}
        })).unwrap();
        let missing = calculate_draft(&retirement, &person, &evidence, payroll(None)).unwrap();
        let zero =
            calculate_draft(&retirement, &person, &evidence, payroll(Some("0".into()))).unwrap();
        assert_eq!(missing["result"]["status"], "CALCULATED");
        assert_eq!(missing["result"], zero["result"]);
        assert_eq!(
            missing["payrollOrigins"][0].get("gross"),
            Some(&Value::Null)
        );
        assert_ne!(missing["sourceVersion"], zero["sourceVersion"]);
    }

    #[test]
    fn duplicate_wage_evidence_uses_nfkc_and_case_folding() {
        let person = Person {
            id: Uuid::new_v4(),
            hire_date: "2023-01-01".into(),
            retired_on: Some("2026-03-31".into()),
            status: "RETIRED".into(),
        };
        let retirement = Retirement {
            id: Uuid::new_v4(),
            employee_id: person.id,
            retired_on: "2026-03-31".into(),
            row_version: 2,
        };
        let evidence: SeveranceEvidence = serde_json::from_value(json!({
            "plan":"STATUTORY","continuityConfirmed":true,"serviceEvidenceRef":"서비스","scheduledMinutes4Weeks":9600,
            "stableWorkingHours":true,"wagePeriods":[{"from":"2026-01-01","to":"2026-03-31","amount":"100","evidenceRef":"Ａbc","source":"DIRECT"}],
            "excludedPeriods":[],"bonus":{"amount":"1","evidenceRef":"aBC"},"annualLeaveAllowance":null,"ordinaryDailyWage":null
        }))
        .unwrap();
        assert_eq!(
            calculate_draft(&retirement, &person, &evidence, vec![])
                .unwrap_err()
                .status,
            422
        );
    }
}

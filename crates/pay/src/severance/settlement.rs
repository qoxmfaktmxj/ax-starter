use super::{conflict, dto::SeverancePayout, service::stored, stale, timestamp};
use ax_finance::posting::{FinanceLine, PostingDetails, create_posted_journal};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
    time::server_time,
    version,
};
use ax_rules::{
    attendance::parse_date,
    severance_tax::{
        Exclusion, SeveranceTaxInput, SeveranceTaxResult, calculate_severance_tax,
        severance_payout_posting_amounts,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SeveranceSettlement {
    #[serde(flatten)]
    payout: SeverancePayout,
    tax: SeveranceTaxResult,
    journal_id: Uuid,
    journal_no: String,
    #[schema(format=DateTime)]
    settled_at: String,
}

async fn posting_lines(
    tx: &mut Tx,
    tax: &SeveranceTaxResult,
) -> Result<Vec<FinanceLine>, ApiProblem> {
    let parts = severance_payout_posting_amounts(tax).ok_or_else(ApiProblem::internal)?;
    let codes = parts
        .iter()
        .map(|part| part.code.to_owned())
        .collect::<Vec<_>>();
    let accounts = ax_finance::accounts::locked(tx, &[], &codes).await?;
    parts
        .into_iter()
        .map(|part| {
            let kind = if part.code == "5110" { "EXPENSE" } else { "LIABILITY" };
            let row = accounts
                .iter()
                .find(|a| a.code == part.code && a.active && a.account_type == kind)
                .ok_or_else(|| {
                    ApiProblem::invalid("퇴직급여(5110), 예수금(2300), 미지급퇴직금(2210), 퇴직연금 이전 미지급금(2220) 계정의 사용 상태와 분류를 확인하세요.")
                })?;
            Ok(FinanceLine {
                account_id: row.id.to_string(),
                debit: part.debit,
                credit: part.credit,
            })
        })
        .collect()
}

pub(super) async fn settle(
    tx: &mut Tx,
    actor: &Actor,
    id: Uuid,
    expected: i64,
    payout: &SeverancePayout,
) -> Result<Value, ApiProblem> {
    let draft = stored(tx, id, true)
        .await?
        .filter(|r| r.finalized_at.is_some())
        .ok_or_else(|| conflict("퇴직금 산정을 먼저 확정하세요."))?;
    if draft.settled_at.is_some() {
        return Err(conflict("이미 퇴직소득세와 지급 전표를 확정했습니다."));
    }
    version::check(draft.row_version, expected).map_err(|_| stale())?;
    let snapshot = draft.snapshot;
    let result = &snapshot["result"];
    let gross = result["grossWon"]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "0" && result["status"] == "CALCULATED")
        .ok_or_else(|| ApiProblem::invalid("지급할 퇴직금 확정액이 없습니다."))?;
    let last = snapshot["retiredOn"]
        .as_str()
        .ok_or_else(ApiProblem::internal)?;
    if payout.payout_date.as_str() < last {
        return Err(ApiProblem::invalid(
            "지급일은 마지막 재직일과 같거나 그 이후여야 합니다.",
        ));
    }
    let exclusions =
        Option::<Vec<Exclusion>>::deserialize(&snapshot["evidence"]["serviceExclusions"])
            .map_err(|_| ApiProblem::internal())?;
    let tax = calculate_severance_tax(&SeveranceTaxInput {
        retirement_income: gross.to_owned(),
        hire_date: snapshot["hireDate"]
            .as_str()
            .ok_or_else(ApiProblem::internal)?
            .to_owned(),
        last_employment_date: last.to_owned(),
        service_exclusions: exclusions.unwrap_or_default(),
        irp_transfer: payout
            .irp_transfer
            .as_ref()
            .map_or("0", |v| v.amount.as_str())
            .to_owned(),
    });
    if tax.status != "CALCULATED" {
        return Err(ApiProblem::invalid(tax.issues.first().map_or(
            "퇴직소득세 산정 조건을 확인하세요.",
            |i| i.message.as_str(),
        )));
    }
    let lines = posting_lines(tx, &tax).await?;
    let journal = create_posted_journal(
        tx,
        PostingDetails {
            id: Uuid::new_v4(),
            posting_date: parse_date(&payout.payout_date).ok_or_else(ApiProblem::internal)?,
            description: format!("{last} 퇴직 / 퇴직금 지급 확정"),
        },
        &lines,
    )
    .await?;
    ax_finance::posting::audit_source(tx, actor, journal.id).await?;
    let now = server_time(tx).await?;
    let settlement = json!({"payoutDate":payout.payout_date,"irpTransfer":payout.irp_transfer,"tax":tax,
        "journalId":journal.id,"journalNo":journal.number,"settledAt":timestamp(now)?});
    let next = version::next(draft.row_version)?;
    sqlx::query!(
        "UPDATE severance_cases SET settlement=$2,journal_id=$3,settled_by=$4,settled_at=$5,row_version=$6 WHERE id=$1",
        draft.id,
        settlement,
        journal.id,
        actor.actor_id,
        now,
        next
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(json!({"id":draft.id,"rowVersion":next}))
}

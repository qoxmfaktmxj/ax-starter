//! 계정과목과 재고평가 통제 계정.
use std::collections::BTreeSet;

use ax_kernel::{
    ApiProblem,
    db::{Tx, db_error},
    validate::parse_id,
    version,
};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{dto::FinanceAccountSave, journal::FinanceLine};

pub const RECEIVABLE_CODE: &str = "1100";
pub const PAYABLE_CODE: &str = "2100";
pub const CASH_CODE: &str = "1010";

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct FinanceAccount {
    pub id: Uuid,
    pub code: String,
    pub name: String,
    #[serde(rename = "type")]
    #[schema(pattern = "^(ASSET|LIABILITY|EQUITY|INCOME|EXPENSE)$")]
    pub account_type: String,
    pub active: bool,
    pub is_bank: bool,
    pub row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinanceWorkspaceAccount {
    #[serde(flatten)]
    account: FinanceAccount,
    inventory_controlled: bool,
}

pub(crate) async fn chart(tx: &mut Tx) -> Result<Vec<FinanceWorkspaceAccount>, ApiProblem> {
    let controlled: BTreeSet<Uuid> =
        sqlx::query!("SELECT inventory_account_id,received_not_billed_account_id FROM inventory_valuation_settings")
            .fetch_all(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?
            .into_iter()
            .flat_map(|r| [r.inventory_account_id, r.received_not_billed_account_id])
            .collect();
    let accounts = sqlx::query_as!(
        FinanceAccount,
        "SELECT id,code,name,type AS account_type,active,is_bank,row_version FROM finance_accounts ORDER BY code"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    Ok(accounts
        .into_iter()
        .map(|account| FinanceWorkspaceAccount {
            inventory_controlled: controlled.contains(&account.id),
            account,
        })
        .collect())
}

pub async fn finance_source_accounts(tx: &mut Tx) -> Result<Vec<FinanceAccount>, ApiProblem> {
    sqlx::query_as!(
        FinanceAccount,
        "SELECT id,code,name,type AS account_type,active,is_bank,row_version FROM finance_accounts WHERE active ORDER BY code"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub async fn assert_inventory_accounts_unrestricted(
    tx: &mut Tx,
    ids: &[Uuid],
    managing_account: bool,
) -> Result<(), ApiProblem> {
    let configured = sqlx::query_scalar!(
        "SELECT org_id FROM inventory_valuation_settings
         WHERE inventory_account_id=ANY($1) OR received_not_billed_account_id=ANY($1)
         OR ($2 AND (cogs_account_id=ANY($1) OR adjustment_account_id=ANY($1) OR price_variance_account_id=ANY($1)))
         LIMIT 1",
        ids,
        managing_account
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if configured.is_some() {
        return Err(ApiProblem::invalid(if managing_account {
            "재고평가에 사용 중인 계정은 중지하거나 은행 계정으로 지정할 수 없습니다."
        } else {
            "평가 재고자산과 미청구매입 계정은 재고/매입 업무에서 전기하세요."
        }));
    }
    Ok(())
}

pub(crate) async fn locked(
    tx: &mut Tx,
    ids: &[Uuid],
    codes: &[String],
) -> Result<Vec<FinanceAccount>, ApiProblem> {
    sqlx::query_as!(
        FinanceAccount,
        "SELECT id,code,name,type AS account_type,active,is_bank,row_version FROM finance_accounts
         WHERE id=ANY($1::uuid[]) OR code=ANY($2::text[]) ORDER BY id FOR SHARE",
        ids,
        codes
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub(crate) async fn validate(tx: &mut Tx, lines: &[FinanceLine]) -> Result<(), ApiProblem> {
    let ids = lines
        .iter()
        .map(|l| l.account_id.as_str())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .map(parse_id)
        .collect::<Result<Vec<_>, _>>()?;
    let found = locked(tx, &ids, &[]).await?;
    if found.len() != ids.len() || found.iter().any(|a| !a.active) {
        return Err(ApiProblem::invalid("사용 중인 계정과목을 선택하세요."));
    }
    if found
        .iter()
        .any(|a| matches!(a.code.as_str(), RECEIVABLE_CODE | PAYABLE_CODE))
    {
        return Err(ApiProblem::invalid(
            "매출채권과 매입채무는 청구/수납/지급 업무에서 전기하세요.",
        ));
    }
    assert_inventory_accounts_unrestricted(tx, &ids, false).await
}

pub(crate) async fn save(tx: &mut Tx, cmd: &FinanceAccountSave) -> Result<Value, ApiProblem> {
    if cmd.is_bank == Some(true) && (cmd.account_type != "ASSET" || cmd.code == RECEIVABLE_CODE) {
        return Err(ApiProblem::invalid(
            "매출채권을 제외한 자산 계정을 은행 계정으로 지정하세요.",
        ));
    }
    let saved = if let (Some(raw_id), Some(expected)) = (&cmd.id, cmd.row_version) {
        let id = parse_id(raw_id)?;
        let current = sqlx::query!(
            "SELECT code,type AS account_type,is_bank,row_version FROM finance_accounts WHERE id=$1 FOR UPDATE",
            id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(version::conflict)?;
        version::check(current.row_version, expected)?;
        if current.code != cmd.code || current.account_type != cmd.account_type {
            return Err(ApiProblem::invalid(
                "등록한 계정의 코드와 분류는 바꿀 수 없습니다.",
            ));
        }
        if current.is_bank && cmd.is_bank == Some(false) {
            return Err(ApiProblem::invalid(
                "등록한 은행 계정의 분류는 해제할 수 없습니다.",
            ));
        }
        if !cmd.active || cmd.is_bank == Some(true) {
            assert_inventory_accounts_unrestricted(tx, &[id], true).await?;
        }
        sqlx::query_as!(
            FinanceAccount,
            "UPDATE finance_accounts SET name=$2,active=$3,is_bank=$4,row_version=$5 WHERE id=$1
             RETURNING id,code,name,type AS account_type,active,is_bank,row_version",
            id,
            cmd.name,
            cmd.active,
            cmd.is_bank.unwrap_or(current.is_bank),
            version::next(current.row_version)?
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
    } else {
        sqlx::query_as!(
            FinanceAccount,
            "INSERT INTO finance_accounts (code,name,type,active,is_bank) VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (code) DO NOTHING RETURNING id,code,name,type AS account_type,active,is_bank,row_version",
            cmd.code,
            cmd.name,
            cmd.account_type,
            cmd.active,
            cmd.is_bank.unwrap_or(false)
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::conflict("이미 등록된 계정코드입니다.", "DUPLICATE_ACCOUNT_CODE"))?
    };
    Ok(json!(saved))
}

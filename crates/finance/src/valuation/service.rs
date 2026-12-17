use std::collections::{HashMap, HashSet};

use ax_auth::policy::permissions_for_role;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    money::Money,
    time::business_date,
    validate::parse_id,
    write::{self, RowLock},
};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use super::{conflict, dto::InventoryValuationCommand, read::stock_balances, valuation_settings};
use crate::{
    authorize,
    inventory::{
        InventoryAccountMapping, InventoryOpening, inventory_ledger_balance, lock_inventory,
        validate_inventory_accounts, verify_inventory_opening,
    },
    posting::assert_posting_open,
    won,
};

const OPERATION: &str = "manufacturing.valuation.open";

pub(super) fn not_found() -> ApiProblem {
    ApiProblem::not_found("재고평가를 조회할 조직을 찾을 수 없습니다.")
}

async fn target(
    tx: &mut Tx,
    session: &Actor,
    actor: &Actor,
    raw: &str,
) -> Result<Uuid, ApiProblem> {
    authorize(session, actor)?;
    let org = sqlx::query_scalar!("SELECT id FROM organizations WHERE id=$1", parse_id(raw)?)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(not_found)?;
    lock_inventory(tx, org).await?;
    Ok(org)
}

pub async fn open_inventory_valuation(
    pool: &PgPool,
    session: &Actor,
    body: &Value,
) -> Result<Value, ApiProblem> {
    let cmd = InventoryValuationCommand::parse(body)?;
    let input = cmd.hash_input();
    write::authorized_write(
        pool,
        session,
        permissions_for_role,
        OPERATION,
        &[],
        |mut tx, actor| async move {
            let org = match target(&mut tx, session, &actor, &cmd.org_id).await {
                Ok(org) => org,
                Err(e) => return (tx, Err(e)),
            };
            let actor_id = actor.actor_id;
            let data = &cmd;
            command::run(
                tx,
                &actor,
                OPERATION,
                &cmd.request_id,
                &input,
                &["reference", "openingJournalId", "balances"],
                |mut tx| async move {
                    let result = save(&mut tx, actor_id, org, data).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn reconcile(
    tx: &mut Tx,
    org: Uuid,
    cmd: &InventoryValuationCommand,
) -> Result<(), ApiProblem> {
    if valuation_settings(tx, org).await?.is_some() {
        return Err(conflict("이미 재고평가를 개시했습니다."));
    }
    let receipt = sqlx::query_scalar!(
        "SELECT r.id FROM purchase_receipts r JOIN purchase_orders o ON o.id=r.order_id
         JOIN approval_requests a ON a.id=o.approval_id
         LEFT JOIN stock_entries e ON e.purchase_receipt_id=r.id
         LEFT JOIN finance_open_items i ON i.receipt_id=r.id
         WHERE a.org_id=$1 AND (e.id IS NULL)<>(i.id IS NULL) LIMIT 1",
        org
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if receipt.is_some() {
        return Err(conflict(
            "재고 반영 또는 매입 청구 한쪽만 완료한 구매 입고를 먼저 대사하세요.",
        ));
    }
    let stock = stock_balances(tx, org).await?;
    let supplied: HashMap<_, _> = cmd
        .balances
        .iter()
        .map(|r| {
            (
                (r.item_id.clone(), r.warehouse_id.clone()),
                r.quantity.parse::<Money>(),
            )
        })
        .collect();
    if supplied.len() != cmd.balances.len()
        || supplied.len() != stock.len()
        || stock.iter().any(|r| {
            let key = (r.item_id.to_string(), r.warehouse_id.to_string());
            !supplied.get(&key).is_some_and(|q| {
                q.as_ref()
                    .is_ok_and(|value| r.quantity.parse::<Money>().ok() == Some(*value))
            })
        })
    {
        return Err(conflict(
            "개시 잔액의 품목/창고 수량이 현재 재고 원장과 일치해야 합니다.",
        ));
    }
    Ok(())
}

async fn accounts(tx: &mut Tx, c: &InventoryValuationCommand) -> Result<[Uuid; 5], ApiProblem> {
    let raw = [
        &c.inventory_account_id,
        &c.received_not_billed_account_id,
        &c.cogs_account_id,
        &c.adjustment_account_id,
        &c.price_variance_account_id,
    ];
    // 원본은 중복과 조회한 계정 ID를 UUID 원문으로 비교한다.
    if raw
        .iter()
        .any(|s| s.bytes().any(|b| b.is_ascii_uppercase()))
    {
        return Err(ApiProblem::invalid(
            if raw.iter().collect::<HashSet<_>>().len() != raw.len() {
                "재고평가 역할마다 서로 다른 계정을 선택하세요."
            } else {
                "재고평가 계정의 분류와 사용 상태를 확인하세요."
            },
        ));
    }
    let ids = [
        parse_id(raw[0])?,
        parse_id(raw[1])?,
        parse_id(raw[2])?,
        parse_id(raw[3])?,
        parse_id(raw[4])?,
    ];
    validate_inventory_accounts(
        tx,
        &InventoryAccountMapping {
            inventory_account_id: Some(ids[0]),
            received_not_billed_account_id: Some(ids[1]),
            cogs_account_id: Some(ids[2]),
            adjustment_account_id: Some(ids[3]),
            price_variance_account_id: Some(ids[4]),
        },
        RowLock::Update,
    )
    .await?;
    let assigned = sqlx::query_scalar!(
        "SELECT org_id FROM inventory_valuation_settings
         WHERE inventory_account_id=ANY($1::uuid[]) OR received_not_billed_account_id=ANY($1)
            OR cogs_account_id=ANY($1) OR adjustment_account_id=ANY($1) OR price_variance_account_id=ANY($1)
         LIMIT 1",
        &ids[..]
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if assigned.is_some() {
        return Err(conflict("다른 조직의 재고평가에 이미 배정한 계정입니다."));
    }
    Ok(ids)
}

async fn save(
    tx: &mut Tx,
    actor: Uuid,
    org: Uuid,
    cmd: &InventoryValuationCommand,
) -> Result<Value, ApiProblem> {
    reconcile(tx, org, cmd).await?;
    let opened_at = OffsetDateTime::now_utc();
    let opened_date = business_date(opened_at);
    assert_posting_open(tx, &[opened_date]).await?;
    let [inventory, accrual, cogs, adjustment, variance] = accounts(tx, cmd).await?;
    let total = cmd
        .balances
        .iter()
        .try_fold(0i128, |sum, row| won(&row.amount).map(|n| sum + n))?;
    let journal = cmd
        .opening_journal_id
        .as_deref()
        .map(parse_id)
        .transpose()?;
    verify_inventory_opening(
        tx,
        InventoryOpening {
            inventory_account_id: inventory,
            effective_date: opened_date,
            amount: Money::from(total),
            journal_id: journal,
            received_not_billed_account_id: Some(accrual),
        },
    )
    .await?;
    if inventory_ledger_balance(tx, accrual, opened_date).await? != Money::ZERO {
        return Err(conflict("개시 전 미청구 계정 잔액이 0원이어야 합니다."));
    }
    sqlx::query!(
        "INSERT INTO inventory_valuation_settings
         (org_id,inventory_account_id,received_not_billed_account_id,cogs_account_id,adjustment_account_id,
          price_variance_account_id,reference,opening_journal_id,opened_date,opened_at,opened_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,date_trunc('milliseconds',$10::timestamptz),$11)",
        org,
        inventory,
        accrual,
        cogs,
        adjustment,
        variance,
        cmd.reference,
        journal,
        opened_date,
        opened_at,
        actor
    )
    .execute(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    if !cmd.balances.is_empty() {
        sqlx::query!(
            r#"WITH opened AS (
                INSERT INTO inventory_valuation_openings (org_id,item_id,warehouse_id,quantity,amount)
                SELECT $1,"itemId","warehouseId",quantity,amount FROM jsonb_to_recordset($2::jsonb)
                  AS input("itemId" uuid,"warehouseId" uuid,quantity numeric,amount numeric)
                RETURNING org_id,item_id,warehouse_id,quantity,amount
            )
            INSERT INTO inventory_valuation_balances (org_id,item_id,warehouse_id,quantity,amount)
            SELECT org_id,item_id,warehouse_id,quantity,amount FROM opened"#,
            org,
            json!(cmd.balances)
        )
        .execute(&mut **tx)
        .await
        .map_err(|e| db_error(&e))?;
    }
    Ok(json!({"id":cmd.org_id}))
}

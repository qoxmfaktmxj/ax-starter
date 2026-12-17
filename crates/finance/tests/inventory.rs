#![allow(clippy::unwrap_used)]
//! 재고평가 개시, 매입 가격차이와 마감 월의 직접 전기를 실제 마이그레이션 위에서 검증한다.
use ax_finance::{
    inventory::{
        InventoryAccountMapping, InventoryAccountingSource, InventoryKind, InventoryOpening,
        InvoiceLineInput, inventory_invoice_lines, inventory_ledger_balance, lock_inventory,
        post_inventory_accounting, verify_inventory_opening,
    },
    posting::{FinanceLine, PostingDetails, create_posted_journal},
};
use ax_kernel::{
    actor::{Actor, DataScope},
    db,
    money::Money,
};
use serde_json::Value;
use sqlx::PgPool;
use std::{fs, path::Path};
use time::{Date, Month};
use uuid::Uuid;

async fn setup(pool: &PgPool) -> Actor {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let path = dir.join(format!("{}.sql", entry["tag"].as_str().unwrap()));
        sqlx::raw_sql(&fs::read_to_string(path).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    let actor_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app_users(issuer,subject,role_code,data_scope)
         VALUES('test','source','PLATFORM_ADMIN','ALL') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    Actor {
        actor_id,
        user_id: actor_id.to_string(),
        session_id: "test".into(),
        permissions: ax_auth::policy::for_role("PLATFORM_ADMIN").permissions,
        role_code: "PLATFORM_ADMIN".into(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

#[sqlx::test]
async fn reconcile_opening_receipts_invoices_and_month_close(pool: PgPool) {
    let actor = setup(&pool).await;
    let mut tx = db::begin(&pool).await.unwrap();
    let cases: Vec<serde_json::Value> = serde_json::from_str(include_str!(
        "../../kernel/tests/fixtures/lock-vectors.json"
    ))
    .unwrap();
    let key = cases.iter().find(|v| v["name"] == "inventory org").unwrap()["input"]
        .as_str()
        .unwrap();
    let org = Uuid::parse_str(key.strip_prefix("inventory:").unwrap()).unwrap();
    lock_inventory(&mut tx, org).await.unwrap();
    for (other, expected) in [(org, false), (Uuid::new_v4(), true)] {
        let free: bool = sqlx::query_scalar(
            "SELECT pg_try_advisory_xact_lock(hashtextextended('inventory:' || $1::uuid::text,0))",
        )
        .bind(other)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(free, expected);
    }
    let ids: Vec<Uuid> = sqlx::query_scalar(
      "WITH added AS (INSERT INTO finance_accounts(code,name,type) VALUES
       ('7201','재고자산','ASSET'),('7202','미청구매입','LIABILITY'),('7203','매출원가','EXPENSE'),
       ('7204','재고조정','EXPENSE'),('7205','매입가격차이','EXPENSE'),('7206','기초 자본','EQUITY'),
       ('7207','매입채무','LIABILITY') RETURNING id,code) SELECT id FROM added ORDER BY code"
    ).fetch_all(&mut *tx).await.unwrap();
    let [
        inventory,
        accrual,
        cogs,
        adjustment,
        variance,
        equity,
        payable,
    ]: [Uuid; 7] = ids.try_into().unwrap();
    let accounts = InventoryAccountMapping {
        inventory_account_id: Some(inventory),
        received_not_billed_account_id: Some(accrual),
        cogs_account_id: Some(cogs),
        adjustment_account_id: Some(adjustment),
        price_variance_account_id: Some(variance),
    };
    let day = Date::from_calendar_date(2075, Month::June, 15).unwrap();
    let details = || PostingDetails {
        id: Uuid::new_v4(),
        posting_date: day,
        description: "재고 시험".into(),
    };
    let opening = create_posted_journal(
        &mut tx,
        details(),
        &[
            FinanceLine {
                account_id: inventory.to_string(),
                debit: "700".into(),
                credit: "0".into(),
            },
            FinanceLine {
                account_id: equity.to_string(),
                debit: "0".into(),
                credit: "700".into(),
            },
        ],
    )
    .await
    .unwrap();
    let input = |id, amount: i32| InventoryOpening {
        inventory_account_id: inventory,
        effective_date: day,
        amount: Money::from(amount),
        journal_id: id,
        received_not_billed_account_id: Some(accrual),
    };
    for invalid in [
        input(Some(Uuid::new_v4()), 700),
        input(Some(opening.id), 701),
        input(None, 700),
    ] {
        assert_eq!(
            verify_inventory_opening(&mut tx, invalid)
                .await
                .unwrap_err()
                .status
                .as_u16(),
            422
        );
    }
    verify_inventory_opening(&mut tx, input(Some(opening.id), 700))
        .await
        .unwrap();
    assert_eq!(
        inventory_ledger_balance(&mut tx, inventory, day)
            .await
            .unwrap(),
        Money::from(700)
    );
    let source = |kind, amount: i32| InventoryAccountingSource {
        details: details(),
        kind,
        amount: Money::from(amount),
        accounts: accounts.clone(),
        loss_account_id: None,
        clearing_amount: None,
    };
    for amount in [330, 270] {
        let receipt =
            post_inventory_accounting(&mut tx, &actor, source(InventoryKind::PurchaseReceipt, 300))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(receipt.status, "POSTED");
        let lines = inventory_invoice_lines(InvoiceLineInput {
            payable_account_id: payable,
            received_not_billed_account_id: accrual,
            price_variance_account_id: variance,
            amount: Money::from(amount),
            receipt_amount: Money::from(300),
        });
        let variance_id = variance.to_string();
        let diff = lines.iter().find(|l| l.account_id == variance_id).unwrap();
        assert_eq!(
            (diff.debit.as_str(), diff.credit.as_str()),
            if amount > 300 {
                ("30", "0")
            } else {
                ("0", "30")
            }
        );
        create_posted_journal(&mut tx, details(), &lines)
            .await
            .unwrap();
    }
    for (id, amount) in [
        (inventory, 1300),
        (accrual, 0),
        (variance, 0),
        (payable, -600),
    ] {
        assert_eq!(
            inventory_ledger_balance(&mut tx, id, day).await.unwrap(),
            Money::from(amount)
        );
    }
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE actor_id=$1 AND action='finance.inventory.post' AND outcome='SUCCESS'",
    ).bind(actor.actor_id).fetch_one(&mut *tx).await.unwrap();
    assert_eq!(count, 2);
    let free: bool = sqlx::query_scalar(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('finance.period:2075-06',0))",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(!free);
    sqlx::query(
        "WITH closer AS (INSERT INTO app_users(issuer,subject,role_code,data_scope)
         VALUES ('test','closer','FINANCE_MANAGER','ALL') RETURNING id)
         INSERT INTO finance_periods(month,evidence,reviewed_by,closed_by,closed_at)
         SELECT '2075-06','{}',$1,id,now() FROM closer",
    )
    .bind(actor.actor_id)
    .execute(&mut *tx)
    .await
    .unwrap();
    for blocked in [
        source(InventoryKind::Sale, 300),
        source(InventoryKind::NoGl, 0),
    ] {
        let error = post_inventory_accounting(&mut tx, &actor, blocked)
            .await
            .unwrap_err();
        assert_eq!(error.code, "PERIOD_CLOSED");
        assert_eq!(error.status.as_u16(), 409);
    }
    tx.rollback().await.unwrap();
}

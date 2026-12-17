#![allow(clippy::unwrap_used)]
//! 실제 수량 원장에 먼저 기록한 뒤 같은 트랜잭션에서 이동평균과 회계 전기를 검증한다.
use std::{collections::BTreeMap, fs, path::Path};

use ax_finance::{
    inventory::{inventory_ledger_balance, lock_inventory},
    posting::{FinanceLine, PostingDetails, create_posted_journal},
    valuation::{
        ReceiptValuation, StockEntryRef, ValuationLeg, open_inventory_valuation,
        post_inventory_valuation, valuation_settings,
    },
};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    db::{self, Tx},
    money::Money,
    time::business_date,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

struct Fixture {
    actor: Actor,
    org: Uuid,
    item: Uuid,
    source: Uuid,
    target: Uuid,
    inventory: Uuid,
    command: Value,
}

async fn setup(pool: &PgPool, quantity: &str, amount: &str) -> Fixture {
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
    let org: Uuid = sqlx::query_scalar(
        "INSERT INTO organizations(code,name) VALUES ('VAL','재고평가 검사') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let actor_id = sqlx::query_scalar(
        "INSERT INTO app_users(issuer,subject,role_code,data_scope,org_id)
        VALUES ('test','valuation','FINANCE_MANAGER','ALL',$1) RETURNING id",
    )
    .bind(org)
    .fetch_one(pool)
    .await
    .unwrap();
    let actor = Actor {
        actor_id,
        user_id: "valuation".into(),
        session_id: "valuation".into(),
        role_code: "FINANCE_MANAGER".into(),
        permissions: ax_auth::policy::permissions_for_role("FINANCE_MANAGER"),
        data_scope: DataScope::All,
        org_id: Some(org),
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    };
    let item = sqlx::query_scalar("INSERT INTO manufacturing_items(org_id,code,name,unit) VALUES ($1,'RAW','원료','개') RETURNING id")
        .bind(org)
        .fetch_one(pool)
        .await
        .unwrap();
    let source = Uuid::new_v4();
    let target = Uuid::new_v4();
    sqlx::query("INSERT INTO manufacturing_warehouses(id,org_id,code,name) VALUES ($1,$3,'A','원창고'),($2,$3,'B','이동창고')")
        .bind(source)
        .bind(target)
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    let accounts: Vec<Uuid> = sqlx::query_scalar(
        "WITH added AS (INSERT INTO finance_accounts(code,name,type) VALUES
           ('7401','재고','ASSET'),('7402','미청구','LIABILITY'),('7403','원가','EXPENSE'),
           ('7404','조정','EXPENSE'),('7405','가격차이','EXPENSE'),('7406','자본','EQUITY')
         RETURNING id,code) SELECT id FROM added ORDER BY code",
    )
    .fetch_all(pool)
    .await
    .unwrap();
    let [inventory, accrual, cogs, adjustment, variance, equity]: [Uuid; 6] =
        accounts.try_into().unwrap();
    let mut tx = db::begin(pool).await.unwrap();
    lock_inventory(&mut tx, org).await.unwrap();
    sqlx::query(
        "WITH entry AS (INSERT INTO stock_entries(org_id,kind) VALUES ($1,'RECEIPT') RETURNING id)
        INSERT INTO stock_movements(entry_id,item_id,warehouse_id,quantity) SELECT id,$2,$3,$4::text::numeric FROM entry",
    )
    .bind(org)
    .bind(item)
    .bind(source)
    .bind(quantity)
    .execute(&mut *tx)
    .await
    .unwrap();
    let posted = create_posted_journal(
        &mut tx,
        PostingDetails {
            id: Uuid::new_v4(),
            posting_date: business_date(OffsetDateTime::now_utc()),
            description: "확인된 기존 재고자산".into(),
        },
        &[
            FinanceLine {
                account_id: inventory.to_string(),
                debit: amount.into(),
                credit: "0".into(),
            },
            FinanceLine {
                account_id: equity.to_string(),
                debit: "0".into(),
                credit: amount.into(),
            },
        ],
    )
    .await
    .unwrap();
    tx.commit().await.unwrap();
    let command = json!({
        "action":"open","orgId":org,"requestId":Uuid::new_v4(),"openingJournalId":posted.id,
        "reference":"대사표 A-1","inventoryAccountId":inventory,"receivedNotBilledAccountId":accrual,
        "cogsAccountId":cogs,"adjustmentAccountId":adjustment,"priceVarianceAccountId":variance,
        "balances":[{"itemId":item,"warehouseId":source,"quantity":quantity,"amount":amount}]
    });
    Fixture {
        actor,
        org,
        item,
        source,
        target,
        inventory,
        command,
    }
}

impl Fixture {
    async fn post(
        &self,
        tx: &mut Tx,
        kind: &str,
        changes: &[(Uuid, &str)],
        cost: Option<&str>,
        restored: Option<i64>,
    ) -> Result<Uuid, ApiProblem> {
        lock_inventory(tx, self.org).await.unwrap();
        let created_at = OffsetDateTime::now_utc();
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO stock_entries(org_id,kind,created_at) VALUES ($1,$2,$3) RETURNING id",
        )
        .bind(self.org)
        .bind(kind)
        .bind(created_at)
        .fetch_one(&mut **tx)
        .await
        .unwrap();
        let mut legs = Vec::new();
        for &(warehouse_id, quantity) in changes {
            let movement = sqlx::query_scalar(
                "INSERT INTO stock_movements(entry_id,item_id,warehouse_id,quantity)
                VALUES ($1,$2,$3,$4::text::numeric) RETURNING id",
            )
            .bind(id)
            .bind(self.item)
            .bind(warehouse_id)
            .bind(quantity)
            .fetch_one(&mut **tx)
            .await
            .unwrap();
            legs.push(ValuationLeg {
                id: movement,
                item_id: self.item,
                warehouse_id,
                quantity: quantity.into(),
            });
        }
        let receipt = cost.map(|s| ReceiptValuation {
            unit_cost: s.into(),
            reference: "평가 근거".into(),
            zero_cost: None,
        });
        let costs = restored.map(|n| BTreeMap::from([(self.item, Money::from(n))]));
        post_inventory_valuation(
            tx,
            &self.actor,
            self.org,
            StockEntryRef {
                id,
                kind: kind.to_owned(),
                created_at,
            },
            &legs,
            receipt.as_ref(),
            costs.as_ref(),
            None,
        )
        .await?;
        Ok(id)
    }
}

#[sqlx::test]
async fn opening_moving_average_and_return_reconcile_to_the_ledger(pool: PgPool) {
    let f = setup(&pool, "10", "100").await;
    let mut wrong = f.command.clone();
    wrong["balances"][0]["quantity"] = json!("11");
    assert_eq!(
        open_inventory_valuation(&pool, &f.actor, &wrong)
            .await
            .unwrap_err()
            .code,
        "INVENTORY_VALUATION_CONFLICT"
    );
    let saved = open_inventory_valuation(&pool, &f.actor, &f.command)
        .await
        .unwrap();
    assert_eq!(saved, json!({"id":f.org}));
    assert_eq!(
        open_inventory_valuation(&pool, &f.actor, &f.command)
            .await
            .unwrap(),
        saved
    );
    let mut fresh = f.command.clone();
    fresh["requestId"] = json!(Uuid::new_v4());
    assert_eq!(
        open_inventory_valuation(&pool, &f.actor, &fresh)
            .await
            .unwrap_err()
            .message,
        "이미 재고평가를 개시했습니다."
    );
    let mut tx = db::begin(&pool).await.unwrap();
    let config = valuation_settings(&mut tx, f.org).await.unwrap().unwrap();
    assert_eq!(config.inventory_account_id, f.inventory);
    // 2 x 2.25 = 4.5원은 5원, 105 x 2 / 12 = 17.5원은 18원으로 올린다.
    let receipt = f
        .post(
            &mut tx,
            "PURCHASE_RECEIPT",
            &[(f.source, "2")],
            Some("2.25"),
            None,
        )
        .await
        .unwrap();
    let issue = f
        .post(&mut tx, "SALES_ISSUE", &[(f.source, "-2")], None, None)
        .await
        .unwrap();
    let transfer = f
        .post(
            &mut tx,
            "TRANSFER",
            &[(f.target, "3"), (f.source, "-3")],
            None,
            None,
        )
        .await
        .unwrap();
    let restored = f
        .post(&mut tx, "SALES_RETURN", &[(f.source, "1")], None, Some(9))
        .await
        .unwrap();
    let returned = f
        .post(
            &mut tx,
            "PURCHASE_RETURN",
            &[(f.target, "-3")],
            None,
            Some(30),
        )
        .await
        .unwrap();
    for (entry, expected) in [
        (receipt, "5"),
        (issue, "-18"),
        (restored, "9"),
        (returned, "-26"),
    ] {
        let value: String = sqlx::query_scalar(
            "SELECT amount::text FROM inventory_valuation_movements WHERE journal_id=$1",
        )
        .bind(entry)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert_eq!(value, expected);
    }
    let moved: Vec<String> = sqlx::query_scalar(
        "SELECT v.amount::text FROM inventory_valuation_movements v
        JOIN stock_movements m ON m.id=v.movement_id WHERE m.entry_id=$1 AND v.journal_id IS NULL ORDER BY v.amount",
    )
    .bind(transfer)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(moved, ["-26", "26"]);
    let total: String = sqlx::query_scalar(
        "SELECT sum(amount)::text FROM inventory_valuation_balances WHERE org_id=$1",
    )
    .bind(f.org)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(total, "70");
    assert_eq!(
        inventory_ledger_balance(
            &mut tx,
            f.inventory,
            business_date(OffsetDateTime::now_utc())
        )
        .await
        .unwrap(),
        Money::from(70)
    );
    let variance: String = sqlx::query_scalar(
        "SELECT credit::text FROM finance_ledger_entries WHERE journal_id=$1 AND account_id=$2",
    )
    .bind(returned)
    .bind(config.price_variance_account_id)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(variance, "4");
    tx.commit().await.unwrap();
}

#[sqlx::test]
async fn large_partial_issue_keeps_all_quantity_digits_and_failed_issues_roll_back(pool: PgPool) {
    let f = setup(&pool, "999999999999999998.000002", "9999999999999999").await;
    open_inventory_valuation(&pool, &f.actor, &f.command)
        .await
        .unwrap();
    let mut tx = db::begin(&pool).await.unwrap();
    let issue = f
        .post(
            &mut tx,
            "ISSUE",
            &[(f.source, "-499999999999999999.000001")],
            None,
            None,
        )
        .await
        .unwrap();
    let cost: String = sqlx::query_scalar(
        "SELECT amount::text FROM inventory_valuation_movements WHERE journal_id=$1",
    )
    .bind(issue)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(cost, "-5000000000000000");
    tx.commit().await.unwrap();

    for (kind, quantity, code) in [
        (
            "ISSUE",
            "-499999999999999999.000002",
            "INVENTORY_VALUATION_CONFLICT",
        ),
        ("RECEIPT", "1", "INVALID_INVENTORY_VALUATION"),
        ("SALES_RETURN", "1", "INVENTORY_VALUATION_CONFLICT"),
    ] {
        let mut tx = db::begin(&pool).await.unwrap();
        let error = f
            .post(&mut tx, kind, &[(f.source, quantity)], None, None)
            .await
            .unwrap_err();
        assert_eq!(error.code, code);
        tx.rollback().await.unwrap();
    }
    let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM stock_entries WHERE org_id=$1")
        .bind(f.org)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(rows, 2);
}

#[sqlx::test]
async fn insufficient_quantity_precedes_large_cost_calculation(pool: PgPool) {
    let f = setup(&pool, "0.000001", "9999999999999999").await;
    open_inventory_valuation(&pool, &f.actor, &f.command)
        .await
        .unwrap();
    let mut tx = db::begin(&pool).await.unwrap();
    let error = f
        .post(
            &mut tx,
            "ISSUE",
            &[(f.source, "-999999999999999999")],
            None,
            None,
        )
        .await
        .unwrap_err();
    assert_eq!(error.status.as_u16(), 409);
    assert_eq!(error.code, "INVENTORY_VALUATION_CONFLICT");
    tx.rollback().await.unwrap();
}

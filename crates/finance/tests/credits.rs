#![allow(clippy::unwrap_used)]
//! 판매 업무에서 매출 전표, 미수금과 성공 감사를 같은 트랜잭션으로 저장한다.
use ax_finance::posting::{FinanceSource, PostingDetails, post_finance_source};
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
async fn sales_invoices_preserve_customer_reference_and_receivable(pool: PgPool) {
    let actor = setup(&pool).await;
    sqlx::query("INSERT INTO finance_accounts(code,name,type) VALUES ('1100','검사 채권','ASSET'),('4100','검사 매출','INCOME')")
        .execute(&pool).await.unwrap();
    let a = Uuid::new_v4();
    let b = Uuid::new_v4();
    for (customer, name, amount, reference) in [
        (a, "가상 고객 A", 1000, "INV-ORIGINAL"),
        (a, "가상 고객 A", 500, "INV-SECOND"),
        (b, "가상 고객 B", 300, "INV-FOREIGN"),
    ] {
        let id = Uuid::new_v4();
        let date = Date::from_calendar_date(2004, Month::February, 1).unwrap();
        let source = FinanceSource::SalesInvoice {
            details: PostingDetails {
                id,
                posting_date: date,
                description: reference.into(),
            },
            amount: Money::from(amount),
            party_id: customer,
            party_name: name.into(),
            reference: reference.into(),
        };
        let mut tx = db::begin(&pool).await.unwrap();
        let posted = post_finance_source(&mut tx, &actor, source).await.unwrap();
        assert_eq!(posted.id, id);
        assert_eq!(posted.status, "POSTED");
        assert_eq!(posted.posting_date, "2004-02-01");
        tx.commit().await.unwrap();
        let item: (Uuid, String, String, String, String, String, String, i32) = sqlx::query_as(
            "SELECT party_id,party_name,reference,side,amount::text,paid::text,credited::text,row_version FROM finance_open_items WHERE id=$1")
            .bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(
            item,
            (
                customer,
                name.to_owned(),
                reference.to_owned(),
                "AR".into(),
                amount.to_string(),
                "0".into(),
                "0".into(),
                1
            )
        );
        let ledger: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT a.code,e.debit::text,e.credit::text FROM finance_ledger_entries e JOIN finance_accounts a ON a.id=e.account_id
             WHERE e.journal_id=$1 ORDER BY e.ordinal")
            .bind(id).fetch_all(&pool).await.unwrap();
        assert_eq!(
            ledger,
            vec![
                ("1100".into(), amount.to_string(), "0".into()),
                ("4100".into(), "0".into(), amount.to_string())
            ]
        );
        let events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_events WHERE actor_id=$1 AND action='finance.source.post' AND outcome='SUCCESS'
             AND subject_ids=jsonb_build_array($2::uuid)")
            .bind(actor.actor_id).bind(id).fetch_one(&pool).await.unwrap();
        assert_eq!(events, 1);
    }
}

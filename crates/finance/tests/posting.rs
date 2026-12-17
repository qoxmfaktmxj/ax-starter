#![allow(clippy::unwrap_used)]
//! 마감 월 잠금과 원천 업무의 전기는 HTTP 요청 없이 호출하는 트랜잭션 경계다.
use ax_finance::posting::{
    FinanceLine, FinanceSource, PayrollAccrual, PostingDetails, assert_posting_open,
    create_posted_journal, post_finance_source, post_payroll_accrual,
};
use ax_kernel::{
    ApiProblem,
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
    sqlx::raw_sql(
        "INSERT INTO finance_accounts(code,name,type) VALUES
         ('1010','검사 예금','ASSET'),('1100','검사 채권','ASSET'),('1500','검사 기계','ASSET'),
         ('4100','검사 매출','INCOME'),('5100','검사 급여','EXPENSE'),
         ('2200','검사 미지급급여','LIABILITY'),('2300','검사 예수금','LIABILITY');
         INSERT INTO app_users(issuer,subject,role_code,data_scope) VALUES
         ('test','reviewer','FINANCE_MANAGER','ALL'),('test','closer','PLATFORM_ADMIN','ALL');
         INSERT INTO finance_periods(month,evidence,reviewed_by,closed_by,closed_at)
         SELECT '2089-04','{}',r.id,c.id,now() FROM app_users r CROSS JOIN app_users c
         WHERE r.subject='reviewer' AND c.subject='closer';",
    )
    .execute(pool)
    .await
    .unwrap();
    let actor_id: Uuid = sqlx::query_scalar("SELECT id FROM app_users WHERE subject='closer'")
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

async fn account(pool: &PgPool, code: &str) -> Uuid {
    sqlx::query_scalar("SELECT id FROM finance_accounts WHERE code=$1")
        .bind(code)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn details(id: Uuid, month: Month) -> PostingDetails {
    PostingDetails {
        id,
        posting_date: Date::from_calendar_date(2089, month, 30).unwrap(),
        description: "원천 전기 검사".into(),
    }
}

fn sale(details: PostingDetails, party_id: Uuid) -> FinanceSource {
    FinanceSource::SalesInvoice {
        details,
        amount: Money::from(450),
        party_id,
        party_name: "검사 고객".into(),
        reference: "검사 매출".into(),
    }
}

fn payroll(details: PostingDetails) -> PayrollAccrual {
    PayrollAccrual {
        details,
        gross: Money::from(293),
        deduction: Money::from(93),
        net: Money::from(200),
        lines: None,
    }
}

fn closed<T: std::fmt::Debug>(result: Result<T, ApiProblem>) {
    let error = result.unwrap_err();
    assert_eq!(error.status.as_u16(), 409);
    assert_eq!(error.code, "PERIOD_CLOSED");
    assert_eq!(
        error.message,
        "마감된 회계기간에는 전표를 저장하거나 전기할 수 없습니다."
    );
}

#[sqlx::test]
async fn closed_period_blocks_every_posting_source(pool: PgPool) {
    let actor = setup(&pool).await;
    let id = Uuid::new_v4();
    let asset = account(&pool, "1500").await;
    let cash = account(&pool, "1010").await;
    let income = account(&pool, "4100").await;
    let lines = [
        FinanceLine {
            account_id: cash.to_string(),
            debit: "293".into(),
            credit: "0".into(),
        },
        FinanceLine {
            account_id: income.to_string(),
            debit: "0".into(),
            credit: "293".into(),
        },
    ];
    let mut tx = db::begin(&pool).await.unwrap();
    let april = || details(id, Month::April);
    let source = FinanceSource::AssetAcquisition {
        details: april(),
        amount: Money::from(293),
        debit_account_id: asset,
        credit_account_id: cash,
    };
    closed(post_finance_source(&mut tx, &actor, source).await);
    closed(post_finance_source(&mut tx, &actor, sale(april(), Uuid::new_v4())).await);
    closed(post_payroll_accrual(&mut tx, &actor, payroll(april())).await);
    closed(create_posted_journal(&mut tx, april(), &lines).await);
    closed(
        assert_posting_open(
            &mut tx,
            &[details(id, Month::May).posting_date, april().posting_date],
        )
        .await,
    );
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM finance_journals WHERE id=$1")
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(count, 0);
    tx.rollback().await.unwrap();
}

#[sqlx::test]
async fn posting_locks_month_and_creates_one_receivable_with_audit(pool: PgPool) {
    let actor = setup(&pool).await;
    let mut tx = db::begin(&pool).await.unwrap();
    let id = Uuid::new_v4();
    let customer = Uuid::new_v4();
    let source = details(id, Month::June);
    assert_posting_open(&mut tx, &[source.posting_date])
        .await
        .unwrap();
    let cases: Vec<Value> = serde_json::from_str(include_str!(
        "../../kernel/tests/fixtures/lock-vectors.json"
    ))
    .unwrap();
    let key = cases
        .iter()
        .find(|v| v["name"] == "finance period")
        .unwrap()["input"]
        .as_str()
        .unwrap();
    let free: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0))")
        .bind(key)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!free);
    let posted = post_finance_source(&mut tx, &actor, sale(source, customer))
        .await
        .unwrap();
    assert_eq!(posted.id, id);
    assert_eq!(posted.status, "POSTED");
    let error = post_finance_source(&mut tx, &actor, sale(details(id, Month::June), customer))
        .await
        .unwrap_err();
    assert_eq!(error.code, "ALREADY_POSTED");
    let pay_id = Uuid::new_v4();
    post_payroll_accrual(&mut tx, &actor, payroll(details(pay_id, Month::June)))
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let item: (String, Uuid, String, String, String) = sqlx::query_as(
        "SELECT i.side,i.party_id,i.amount::text,i.paid::text,a.code FROM finance_open_items i
         JOIN finance_accounts a ON a.id=i.account_id WHERE i.id=$1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        item,
        (
            "AR".into(),
            customer,
            "450".into(),
            "0".into(),
            "1100".into()
        )
    );
    for (journal, count, amount) in [(id, 2, "450"), (pay_id, 3, "293")] {
        let totals: (i64, String, String) = sqlx::query_as(
            "SELECT count(*),sum(debit)::text,sum(credit)::text FROM finance_ledger_entries WHERE journal_id=$1",
        )
        .bind(journal).fetch_one(&pool).await.unwrap();
        assert_eq!(totals, (count, amount.into(), amount.into()));
        let events: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_events WHERE actor_id=$1 AND action='finance.source.post'
             AND outcome='SUCCESS' AND subject_ids=jsonb_build_array($2::uuid)",
        )
        .bind(actor.actor_id)
        .bind(journal)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(events, 1);
    }
}

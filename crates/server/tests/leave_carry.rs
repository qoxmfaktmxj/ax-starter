#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 실제 마이그레이션을 적용한 DB에서 이월 만료와 법정 사용분을 검증한다.
use std::path::Path;

use ax_auth::policy::for_role;
use ax_kernel::{
    actor::{Actor, DataScope, Permission},
    db,
    time::{Clock, business_date},
};
use ax_time::leave::{
    LeaveCommand, LeavePolicy, LeaveQuery,
    accrual_ledger::{get_statutory_lots, read_statutory_ledger},
    change_leave, get_leave_overview, read_balance,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-000000000001";
const EMP: &str = "b0000000-0000-4000-8000-000000000001";
const ACTOR: &str = "c0000000-0000-4000-8000-000000000001";
const SOURCE: &str = "d0000000-0000-4000-8000-000000000001";
const TARGET: &str = "d0000000-0000-4000-8000-000000000002";

fn policy(id: &str, year: i32) -> LeavePolicy {
    LeavePolicy {
        id: id.parse().unwrap(),
        year,
        code: "AL".into(),
        name: "연차".into(),
        unit: 30,
    }
}

async fn setup(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    ax_server::migrate::run(pool, &dir).await.unwrap();
    sqlx::raw_sql(&format!(
        r#"
        INSERT INTO organizations (id,code,name) VALUES ('{ORG}','TEST','시험 조직');
        INSERT INTO employees (id,org_id,employee_no,name,hire_date)
            VALUES ('{EMP}','{ORG}','T1','시험 사원','2020-01-01');
        INSERT INTO app_users (id,issuer,subject,role_code,data_scope,org_id)
            VALUES ('{ACTOR}','test','manager','HR_ADMIN','ALL','{ORG}');
        INSERT INTO leave_policies (id,year,code,name,unit)
            VALUES ('{SOURCE}',2025,'AL','연차',30),('{TARGET}',2026,'AL','연차',30);
        INSERT INTO leave_grants (policy_id,employee_id,actor_id,minutes)
            VALUES ('{SOURCE}','{EMP}','{ACTOR}',600),('{TARGET}','{EMP}','{ACTOR}',30);
    "#
    ))
    .execute(pool)
    .await
    .unwrap();
}

// tests/integration/leave-carry.test.ts의 예약, 사용, 만료 후 취소 잔액.
#[sqlx::test]
async fn carry_expires_after_last_seoul_day(pool: PgPool) {
    setup(&pool).await;
    let mut tx = db::begin(&pool).await.unwrap();
    let employee: Uuid = EMP.parse().unwrap();
    let source = policy(SOURCE, 2025);
    let target = policy(TARGET, 2026);
    let before = Clock::Fixed(
        sqlx::query_scalar("SELECT '2026-01-31 14:59:59.999Z'::timestamptz")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
    );
    let after = Clock::Fixed(
        sqlx::query_scalar("SELECT '2026-01-31 15:00:00Z'::timestamptz")
            .fetch_one(&mut *tx)
            .await
            .unwrap(),
    );
    let jan = business_date(before.now(&mut tx).await.unwrap());
    let feb = business_date(after.now(&mut tx).await.unwrap());
    sqlx::raw_sql(&format!(
        r#"
        INSERT INTO leave_requests (policy_id,employee_id,org_id,actor_id,leave_date,"start","end",minutes,segments,reason,status) VALUES
            ('{SOURCE}','{EMP}','{ORG}','{ACTOR}','2025-12-02','09:00','10:00',60,'[]','사용','APPROVED'),
            ('{SOURCE}','{EMP}','{ORG}','{ACTOR}','2025-12-03','09:00','10:00',60,'[]','예약','PENDING');
        INSERT INTO leave_carryovers (employee_id,source_policy_id,target_policy_id,minutes,limit_minutes,valid_through,actor_id)
            VALUES ('{EMP}','{SOURCE}','{TARGET}',240,300,'2026-01-31','{ACTOR}');
    "#
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let origin = read_balance(&mut tx, employee, &source, jan).await.unwrap();
    assert_eq!(
        (
            origin.granted,
            origin.pending,
            origin.used,
            origin.carried_out,
            origin.available
        ),
        (600, 60, 60, 240, 240)
    );
    let initial = read_balance(&mut tx, employee, &target, jan).await.unwrap();
    assert_eq!(
        (initial.granted, initial.carried_in, initial.available),
        (30, 240, 270)
    );
    assert_eq!(initial.carry_valid_through.as_deref(), Some("2026-01-31"));
    sqlx::raw_sql(&format!(
        r#"
        INSERT INTO leave_requests (policy_id,employee_id,org_id,actor_id,leave_date,"start","end",minutes,carry_minutes,segments,reason,status) VALUES
            ('{TARGET}','{EMP}','{ORG}','{ACTOR}','2026-01-20','09:00','10:00',60,60,'[]','사용','APPROVED'),
            ('{TARGET}','{EMP}','{ORG}','{ACTOR}','2026-01-21','09:00','10:00',60,60,'[]','예약','PENDING');
    "#
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    let held = read_balance(&mut tx, employee, &target, jan).await.unwrap();
    assert_eq!(
        (held.carry_pending, held.carry_used, held.available),
        (60, 60, 150)
    );
    let expired = read_balance(&mut tx, employee, &target, feb).await.unwrap();
    assert_eq!(
        (
            expired.carry_expired,
            expired.carry_pending,
            expired.carry_used,
            expired.available
        ),
        (120, 60, 60, 30)
    );
    sqlx::query(
        "UPDATE leave_requests SET status='CANCELLED' WHERE policy_id=$1 AND status='PENDING'",
    )
    .bind(target.id)
    .execute(&mut *tx)
    .await
    .unwrap();
    let cancelled = read_balance(&mut tx, employee, &target, feb).await.unwrap();
    assert_eq!(
        (
            cancelled.carry_expired,
            cancelled.carry_pending,
            cancelled.carry_used,
            cancelled.available
        ),
        (180, 0, 60, 30)
    );
}

#[sqlx::test]
async fn statutory_allocations_do_not_reduce_regular_balance_twice(pool: PgPool) {
    setup(&pool).await;
    let employee: Uuid = EMP.parse().unwrap();
    let policy = policy(TARGET, 2026);
    sqlx::raw_sql(&format!(
        r#"
        INSERT INTO leave_accrual_reviews (employee_id,org_id,policy_id,version,snapshot,reviewed_by)
            VALUES ('{EMP}','{ORG}','{TARGET}','v1','{{"result":{{"days":1,"ruleVersion":"r1"}},"manualTransfers":[{{"transferredMinutes":30}}]}}','{ACTOR}');
        INSERT INTO leave_statutory_entitlements (employee_id,org_id,review_id,policy_code,kind,period_start,period_end,valid_from,valid_through,minutes,manual_offset_minutes,posted_by)
            SELECT '{EMP}','{ORG}',id,'AL','ANNUAL','2025-01-01','2025-12-31','2026-01-01','2026-06-30',480,60,'{ACTOR}' FROM leave_accrual_reviews;
        INSERT INTO leave_statutory_manual_matches (entitlement_id,grant_id,minutes,transferred_minutes)
            SELECT e.id,g.id,30,30 FROM leave_statutory_entitlements e CROSS JOIN leave_grants g WHERE g.policy_id='{TARGET}';
        INSERT INTO leave_requests (policy_id,employee_id,org_id,actor_id,leave_date,"start","end",minutes,segments,reason,status) VALUES
            ('{TARGET}','{EMP}','{ORG}','{ACTOR}','2026-01-20','09:00','10:00',60,'[]','사용','APPROVED'),
            ('{TARGET}','{EMP}','{ORG}','{ACTOR}','2026-01-21','09:00','10:00',60,'[]','예약','PENDING'),
            ('{TARGET}','{EMP}','{ORG}','{ACTOR}','2026-01-22','09:00','10:00',60,'[]','취소','CANCELLED');
        INSERT INTO leave_statutory_allocations (entitlement_id,request_id,minutes)
            SELECT e.id,r.id,60 FROM leave_statutory_entitlements e CROSS JOIN leave_requests r;
    "#
    ))
    .execute(&pool)
    .await
    .unwrap();
    let mut tx = db::begin(&pool).await.unwrap();
    let june = sqlx::query_scalar("SELECT '2026-06-30'::date")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let july = sqlx::query_scalar("SELECT '2026-07-01'::date")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let b = read_balance(&mut tx, employee, &policy, june)
        .await
        .unwrap();
    assert_eq!(
        (
            b.regular_available,
            b.statutory_available,
            b.statutory_pending,
            b.statutory_used,
            b.available
        ),
        (0, 300, 60, 60, 300)
    );
    assert!(
        get_statutory_lots(&mut tx, employee, "AL", june, july)
            .await
            .unwrap()
            .is_empty()
    );
    let rows = read_statutory_ledger(&mut tx, employee, july)
        .await
        .unwrap();
    assert_eq!(rows.len(), 1);
    let row = &rows[0];
    assert_eq!(
        (
            row.available,
            row.expired,
            row.pending,
            row.used,
            row.manual_transferred_minutes
        ),
        (0, 300, 60, 60, 30)
    );
    assert_eq!(row.requests.len(), 3);
    assert_eq!(row.requests[0].status, "CANCELLED");
    assert_eq!(row.rule_version, "r1");
}

// TS 고정 시계 시험에서 HTTP로 제어할 수 없는 요청 시점 권한과 만료 전후의 서비스 흐름.
#[sqlx::test]
async fn carry_service_rechecks_access_and_expiry(pool: PgPool) {
    setup(&pool).await;
    let member_id = Uuid::new_v4();
    let manager_emp = Uuid::new_v4();
    sqlx::raw_sql(&format!(
        r#"
        INSERT INTO employees (id, org_id, employee_no, name, hire_date)
            VALUES ('{manager_emp}', '{ORG}', 'T2', '가상 관리자', '2020-01-01');
        UPDATE app_users SET employee_id = '{manager_emp}' WHERE id = '{ACTOR}';
        INSERT INTO app_users (id, issuer, subject, role_code, data_scope, org_id, employee_id)
            VALUES ('{member_id}', 'test', 'member', 'ORG_MANAGER', 'ORG', '{ORG}', '{EMP}');
        INSERT INTO day_work_plans (id, org_id, employee_id, start_date, end_date, plan, assigned_by)
            VALUES (gen_random_uuid(), '{ORG}', '{EMP}', '2025-12-01', '2026-02-28',
                '{{"from":"2025-12-01","to":"2026-02-28","weekdays":[1,2,3,4,5,6,7],
                   "start":"09:00","end":"18:00","breakStart":"12:00","breakEnd":"13:00","daysOff":[]}}',
                '{ACTOR}');
        "#
    ))
    .execute(&pool)
    .await
    .unwrap();
    let actor = |id: Uuid, employee_id, role: &str, data_scope| Actor {
        actor_id: id,
        user_id: id.to_string(),
        session_id: Uuid::new_v4().to_string(),
        role_code: role.to_owned(),
        permissions: for_role(role).permissions,
        data_scope,
        org_id: Some(ORG.parse().unwrap()),
        employee_id: Some(employee_id),
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    };
    let admin = actor(
        ACTOR.parse().unwrap(),
        manager_emp,
        "HR_ADMIN",
        DataScope::All,
    );
    let employee = actor(
        member_id,
        EMP.parse().unwrap(),
        "ORG_MANAGER",
        DataScope::Org,
    );
    let jan = Clock::Fixed(
        sqlx::query_scalar("SELECT '2026-01-15 09:00:00+09'::timestamptz")
            .fetch_one(&pool)
            .await
            .unwrap(),
    );
    let feb = Clock::Fixed(
        sqlx::query_scalar("SELECT '2026-02-01 09:00:00+09'::timestamptz")
            .fetch_one(&pool)
            .await
            .unwrap(),
    );
    let request = |policy: &str, date: &str| {
        LeaveCommand::parse(&json!({
            "requestId": Uuid::new_v4(), "action": "request", "policyId": policy,
            "date": date, "start": "09:00", "end": "10:00", "reason": "검증 일정",
        }))
        .unwrap()
    };
    let decide = |action: &str, result: &Value| {
        LeaveCommand::parse(&json!({
            "requestId": Uuid::new_v4(), "action": action, "leaveId": result["id"], "rowVersion": 1
        }))
        .unwrap()
    };
    let old = change_leave(&pool, &employee, request(SOURCE, "2025-12-02"), jan)
        .await
        .unwrap();
    change_leave(&pool, &employee, request(SOURCE, "2025-12-03"), jan)
        .await
        .unwrap();
    change_leave(&pool, &admin, decide("approve", &old), jan)
        .await
        .unwrap();

    let manage =
        LeaveQuery::parse(Some(&format!("year=2026&view=manage&employeeId={EMP}"))).unwrap();
    let options = get_leave_overview(&pool, &admin, manage, jan)
        .await
        .unwrap()
        .carry_options;
    assert_eq!(options.len(), 1);
    let source = &options[0].source;
    assert_eq!(
        (
            source.available,
            source.regular_available,
            source.pending,
            source.used
        ),
        (480, 480, 60, 60)
    );
    assert_eq!(options[0].target_policy.id.to_string(), TARGET);

    let carry = || {
        LeaveCommand::parse(&json!({
            "action": "carry", "requestId": Uuid::new_v4(), "employeeId": EMP, "sourcePolicyId": SOURCE,
            "targetPolicyId": TARGET, "minutes": 240, "limitMinutes": 300, "validThrough": "2026-01-31"
        }))
        .unwrap()
    };
    let (first, second) = (carry(), carry());
    let (a, b) = tokio::join!(
        change_leave(&pool, &admin, first.clone(), jan),
        change_leave(&pool, &admin, second.clone(), jan)
    );
    let (winner, saved, duplicate) = if let Ok(saved) = a {
        (first, saved, b.unwrap_err())
    } else {
        (second, b.unwrap(), a.unwrap_err())
    };
    assert_eq!(duplicate.status.as_u16(), 409);
    assert_eq!(duplicate.code, "LEAVE_CONFLICT");
    assert_eq!(
        change_leave(&pool, &admin, winner.clone(), jan)
            .await
            .unwrap(),
        saved
    );
    let mut narrowed = admin.clone();
    narrowed.permissions.remove(&Permission::LeaveManage);
    let denied = change_leave(&pool, &narrowed, winner, jan)
        .await
        .unwrap_err();
    assert_eq!(denied.status.as_u16(), 403);

    let overview = |query: &str, clock| {
        get_leave_overview(
            &pool,
            &employee,
            LeaveQuery::parse(Some(query)).unwrap(),
            clock,
        )
    };
    for (query, available) in [("year=2025", 240), ("year=2026", 270)] {
        let view = overview(query, jan).await.unwrap();
        assert_eq!(view.balances[0].available, available);
        assert_eq!(
            serde_json::to_value(view.carry_history).unwrap(),
            json!([{
                "id": saved["id"], "code": "AL", "sourceYear": 2025, "targetYear": 2026,
                "minutes": 240, "limitMinutes": 300, "validThrough": "2026-01-31"
            }])
        );
    }
    // 만료 후의 휴가일과 만료 후의 신청 시각은 각각 잔액에서 이월분을 제외한다.
    let late = change_leave(&pool, &employee, request(TARGET, "2026-02-01"), jan)
        .await
        .unwrap_err();
    assert_eq!(late.status.as_u16(), 409);
    assert_eq!(late.message, "신청 가능한 휴가 잔액이 부족합니다.");
    let used = change_leave(&pool, &employee, request(TARGET, "2026-01-20"), jan)
        .await
        .unwrap();
    let held = change_leave(&pool, &employee, request(TARGET, "2026-01-21"), jan)
        .await
        .unwrap();
    change_leave(&pool, &admin, decide("approve", &used), jan)
        .await
        .unwrap();
    for (clock, expired, available) in [(jan, 0, 150), (feb, 120, 30)] {
        let view = overview("year=2026", clock).await.unwrap();
        let b = &view.balances[0];
        assert_eq!(
            (b.carry_used, b.carry_pending, b.carry_expired, b.available),
            (60, 60, expired, available)
        );
    }
    let late = change_leave(&pool, &employee, request(TARGET, "2026-01-22"), feb)
        .await
        .unwrap_err();
    assert_eq!(late.status.as_u16(), 409);
    assert_eq!(late.message, "신청 가능한 휴가 잔액이 부족합니다.");
    change_leave(&pool, &employee, decide("cancel", &held), feb)
        .await
        .unwrap();
    let cancelled = overview("year=2026", feb).await.unwrap();
    let b = &cancelled.balances[0];
    assert_eq!(
        (b.carry_used, b.carry_pending, b.carry_expired, b.available),
        (60, 0, 180, 30)
    );

    let audits: Vec<(String, Value)> = sqlx::query_as(
        "SELECT outcome::text, subject_ids FROM audit_events
         WHERE actor_id = $1 AND action = 'leave.carry' ORDER BY outcome::text",
    )
    .bind(admin.actor_id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        audits,
        vec![
            ("DENIED".to_owned(), json!([])),
            ("FAILED".to_owned(), json!([])),
            (
                "SUCCESS".to_owned(),
                json!([EMP, SOURCE, TARGET, saved["id"]])
            ),
        ]
    );
}

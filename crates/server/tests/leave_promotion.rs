#![allow(clippy::unwrap_used)]
//! 실제 마이그레이션 위에서 사용촉진과 만료일 경계를 검증한다.
use std::path::Path;

use ax_auth::policy::for_role;
use ax_kernel::{
    actor::{Actor, DataScope},
    db,
    time::Clock,
};
use ax_time::leave::{accrual_ledger::read_statutory_ledger, promotion};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

async fn clock(pool: &PgPool, day: &str) -> Clock {
    Clock::Fixed(
        sqlx::query_scalar("SELECT ($1::text || 'T09:00:00+09')::timestamptz")
            .bind(day)
            .fetch_one(pool)
            .await
            .unwrap(),
    )
}

async fn account(pool: &PgPool, org: Uuid, role: &str, scope: DataScope) -> Actor {
    let actor = Uuid::new_v4();
    let employee = Uuid::new_v4();
    sqlx::query("INSERT INTO employees(id,employee_no,name,org_id,hire_date) VALUES ($1,$2,'촉진 사원',$3,'2024-08-15')")
        .bind(employee).bind(&employee.to_string()[..16]).bind(org).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO app_users(id,issuer,subject,employee_id,org_id,role_code,data_scope) VALUES ($1,'test',$2,$3,$4,$5,$6)")
        .bind(actor).bind(actor.to_string()).bind(employee).bind(org).bind(role)
        .bind(serde_json::to_value(scope).unwrap().as_str().unwrap()).execute(pool).await.unwrap();
    Actor {
        actor_id: actor,
        user_id: actor.to_string(),
        session_id: Uuid::new_v4().to_string(),
        role_code: role.into(),
        permissions: for_role(role).permissions,
        data_scope: scope,
        org_id: Some(org),
        employee_id: Some(employee),
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

async fn setup(pool: &PgPool) -> (Actor, Actor, Uuid, Uuid) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    ax_server::migrate::run(pool, &dir).await.unwrap();
    let org = Uuid::new_v4();
    sqlx::query("INSERT INTO organizations(id,code,name) VALUES ($1,'PROM','촉진 시험')")
        .bind(org)
        .execute(pool)
        .await
        .unwrap();
    let hr = account(pool, org, "HR_ADMIN", DataScope::All).await;
    let member = account(pool, org, "PURCHASE_REQUESTER", DataScope::SelfOnly).await;
    let employee = member.employee_id.unwrap();
    let policy:Uuid=sqlx::query_scalar("INSERT INTO leave_policies(year,code,name,unit) VALUES(2026,'PROM','연차',30) RETURNING id")
        .fetch_one(pool).await.unwrap();
    let lot=sqlx::query_scalar("WITH review AS (
        INSERT INTO leave_accrual_reviews(employee_id,org_id,policy_id,version,snapshot,reviewed_by)
        VALUES ($1,$2,$3,'test',$4,$5) RETURNING id)
        INSERT INTO leave_statutory_entitlements(employee_id,org_id,review_id,policy_code,kind,period_start,period_end,valid_from,valid_through,minutes,posted_by)
        SELECT $1,$2,id,'PROM','ANNUAL','2025-08-15','2026-08-14','2026-08-15','2027-08-14',7200,$5 FROM review RETURNING id")
        .bind(employee).bind(org).bind(policy).bind(json!({"input":{"schedule":{"kind":"FULL_TIME","standardDailyMinutes":480}},"result":{"days":15,"ruleVersion":"test"}}))
        .bind(hr.actor_id).fetch_one(pool).await.unwrap();
    (hr, member, policy, lot)
}

#[sqlx::test]
async fn notices_plan_and_expiry_follow_seoul_dates(pool: PgPool) {
    let (hr, member, _, id) = setup(&pool).await;
    let first = json!({"requestId":Uuid::new_v4(),"action":"issueFirst","entitlementId":id});
    let early = clock(&pool, "2027-02-10").await;
    let error = promotion::change(&pool, &hr, &first, early)
        .await
        .unwrap_err();
    assert_eq!(error.status.as_u16(), 422);
    let feb = clock(&pool, "2027-02-20").await;
    let notice = promotion::change(&pool, &hr, &first, feb).await.unwrap();
    assert_eq!(
        promotion::change(&pool, &hr, &first, feb).await.unwrap(),
        notice
    );
    let own = promotion::read(&pool, &member, Some("view=self"), feb)
        .await
        .unwrap();
    let lot = &own.lots[0];
    assert_eq!(lot.schedule.first_start, "2027-02-15");
    assert_eq!(lot.schedule.first_end, "2027-02-24");
    assert_eq!(lot.schedule.second_deadline, "2027-06-14");
    assert_eq!(lot.due_on.as_deref(), Some("2027-03-02"));
    assert_eq!(lot.notices[0].read_at, None);
    let read =
        || json!({"requestId":Uuid::new_v4(),"action":"acknowledge","noticeId":notice["id"]});
    let seen = promotion::change(&pool, &member, &read(), feb)
        .await
        .unwrap();
    assert_eq!(
        promotion::change(&pool, &member, &read(), feb)
            .await
            .unwrap(),
        seen
    );
    let days = |month: u8, count: u8| {
        (1..=count)
            .map(|d| json!({"date":format!("2027-{month:02}-{d:02}"),"minutes":480}))
            .collect::<Vec<Value>>()
    };
    let plan = json!({"action":"submitPlan","requestId":Uuid::new_v4(),"rowVersion":1,"entitlementId":id,"entries":days(3,2)});
    assert_eq!(
        promotion::change(&pool, &member, &plan, feb).await.unwrap()["rowVersion"],
        2
    );
    let march = clock(&pool, "2027-03-05").await;
    let second = |n| json!({"action":"issueSecond","requestId":Uuid::new_v4(),"rowVersion":2,"entitlementId":id,"designations":days(4,n)});
    assert_eq!(
        promotion::change(&pool, &hr, &second(1), march)
            .await
            .unwrap_err()
            .status
            .as_u16(),
        422
    );
    assert_eq!(
        promotion::change(&pool, &hr, &second(13), march)
            .await
            .unwrap()["rowVersion"],
        3
    );
    let done = promotion::read(&pool, &hr, Some("view=manage&stage=all"), march)
        .await
        .unwrap();
    let row = &done.lots[0];
    assert_eq!(row.notices[1].required_minutes, Some(6240));
    assert_eq!(row.notices[1].window_start, "2027-02-20");
    assert_eq!(row.notices[1].window_end, "2027-06-14");
    assert_eq!(row.notices[0].read_at.as_deref(), seen["readAt"].as_str());
    let range = Some("view=manage&from=2026-01-01&to=2027-12-31");
    let last = clock(&pool, "2027-08-14").await;
    assert!(
        promotion::expiry(&pool, &hr, range, last)
            .await
            .unwrap()
            .items
            .is_empty()
    );
    let after = clock(&pool, "2027-08-15").await;
    let expired = promotion::expiry(&pool, &hr, range, after).await.unwrap();
    let item = &expired.items[0];
    assert_eq!(
        (
            item.unused_minutes,
            item.daily_minutes,
            item.unused_days,
            item.payout_required
        ),
        (7200, Some(480), Some(15.0), Some(false))
    );
    assert_eq!(serde_json::to_value(item.promotion.status).unwrap(), "MET");
    assert_eq!(item.promotion.plan_on_time, Some(true));
    assert_eq!(item.promotion.first_in_window, Some(true));
    assert_eq!(item.promotion.second_in_window, Some(true));
}

#[sqlx::test]
async fn late_first_notice_preserves_payout_basis(pool: PgPool) {
    let (hr, member, _, id) = setup(&pool).await;
    let late = clock(&pool, "2027-03-01").await;
    let mut body = json!({"requestId":Uuid::new_v4(),"action":"issueFirst","entitlementId":id});
    assert_eq!(
        promotion::change(&pool, &hr, &body, late)
            .await
            .unwrap_err()
            .status
            .as_u16(),
        422
    );
    body["outsideReason"] = json!("지연 발송");
    promotion::change(&pool, &hr, &body, late).await.unwrap();
    let after = clock(&pool, "2027-08-20").await;
    let basis = promotion::expiry(
        &pool,
        &member,
        Some("view=self&from=2027-01-01&to=2027-12-31"),
        after,
    )
    .await
    .unwrap();
    let item = &basis.items[0];
    assert_eq!(item.entitlement_id, id);
    assert_eq!(item.promotion.first_in_window, Some(false));
    assert_eq!(
        serde_json::to_value(item.promotion.status).unwrap(),
        "NOT_MET"
    );
    assert_eq!(item.payout_required, Some(true));
}

// 반려와 승인 이력이 모두 남되 실제 사용분과 수동 대사분만 만료 잔액에서 제외한다.
#[sqlx::test]
async fn rejected_request_remains_in_expired_ledger(pool: PgPool) {
    let (hr, member, policy, lot) = setup(&pool).await;
    let employee = member.employee_id.unwrap();
    sqlx::query(
        "UPDATE leave_statutory_entitlements SET minutes=480,manual_offset_minutes=60 WHERE id=$1",
    )
    .bind(lot)
    .execute(&pool)
    .await
    .unwrap();
    for status in ["REJECTED", "APPROVED"] {
        sqlx::query(r#"WITH req AS (
            INSERT INTO leave_requests(policy_id,employee_id,org_id,actor_id,leave_date,"start","end",minutes,segments,reason,status)
            VALUES($1,$2,$3,$4,'2026-10-20','09:00','14:00',300,'[]','원장 검증',$5::text::leave_status) RETURNING id)
            INSERT INTO leave_statutory_allocations(entitlement_id,request_id,minutes) SELECT $6,id,300 FROM req"#)
            .bind(policy).bind(employee).bind(hr.org_id).bind(member.actor_id).bind(status).bind(lot).execute(&pool).await.unwrap();
    }
    let mut tx = db::begin(&pool).await.unwrap();
    let after = sqlx::query_scalar("SELECT '2027-08-15'::date")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let rows = read_statutory_ledger(&mut tx, employee, after)
        .await
        .unwrap();
    let row = &rows[0];
    assert_eq!(
        (row.available, row.expired, row.used, row.pending),
        (0, 120, 300, 0)
    );
    assert_eq!(row.requests.len(), 2);
    for status in ["REJECTED", "APPROVED"] {
        assert!(
            row.requests
                .iter()
                .any(|r| r.status == status && r.minutes == 300)
        );
    }
}

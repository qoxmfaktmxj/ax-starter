#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_approval::approvals::list`, `ax_approval::education::latest_draft`. 기대값은 TS
//! `packages/server/approvals/service.ts:203-285`, `education-requests/service.ts:44-101`의 규칙이다.
//! 홈이 쓰는 대기 결재함 3건과 최신 초안은 `tests/api/home.test.ts`가 Next와 HTTP로 대조한다.

use std::{fs, path::Path};

use ax_approval::{
    approvals::{ApprovalBox, ApprovalPageSize, list},
    education::latest_draft,
};
use ax_auth::policy;
use ax_kernel::actor::{Actor, DataScope};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ORG: &str = "a0000000-0000-4000-8000-00000000000a";
const OTHER_ORG: &str = "a0000000-0000-4000-8000-00000000000b";
const REVIEWER_EMP: &str = "e0000000-0000-4000-8000-000000000001";
const APPLICANT_EMP: &str = "e0000000-0000-4000-8000-000000000002";
const REVIEWER: &str = "d0000000-0000-4000-8000-000000000001";
const REQUESTER: &str = "d0000000-0000-4000-8000-000000000002";
const BUYER: &str = "d0000000-0000-4000-8000-000000000003";
const ADMIN: &str = "d0000000-0000-4000-8000-000000000004";
const LOOSE: &str = "d0000000-0000-4000-8000-000000000005";

async fn setup(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::raw_sql(&format!(
        r#"INSERT INTO organizations (id, code, name) VALUES
             ('{ORG}', 'ORG', '조직'), ('{OTHER_ORG}', 'OTHER', '다른 조직');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date) VALUES
             ('{REVIEWER_EMP}', 'E-01', '검토자', '{ORG}', '2026-01-02'),
             ('{APPLICANT_EMP}', 'E-02', '신청자', '{ORG}', '2026-01-02');
           INSERT INTO app_users (id, issuer, subject, employee_id, org_id, role_code, data_scope) VALUES
             ('{REVIEWER}', 'local-password', 'reviewer', '{REVIEWER_EMP}', '{ORG}', 'EDUCATION_REVIEWER', 'ORG'),
             ('{REQUESTER}', 'local-password', 'requester', '{APPLICANT_EMP}', '{ORG}', 'PURCHASE_REQUESTER', 'ORG'),
             ('{BUYER}', 'local-password', 'buyer', NULL, '{ORG}', 'PURCHASER', 'ORG'),
             ('{ADMIN}', 'local-password', 'admin', '{APPLICANT_EMP}', '{ORG}', 'HR_ADMIN', 'ALL'),
             ('{LOOSE}', 'local-password', 'loose', NULL, '{ORG}', 'EDUCATION_REVIEWER', 'ORG');"#
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn actor(id: &str, role: &str) -> Actor {
    Actor {
        actor_id: id.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions: policy::for_role(role).permissions,
        role_code: role.to_owned(),
        data_scope: DataScope::Org,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

/// 접수 번호 `receipt`, 제출 시각 `at`인 신청을 넣고 id를 돌려준다.
async fn request(pool: &PgPool, receipt: i64, owner: &str, kind: &str, at: &str) -> Uuid {
    sqlx::query_scalar(&format!(
        "INSERT INTO approval_requests (receipt, kind, title, owner_id, employee_id, org_id, applicant, organization, submitted_at)
         VALUES ($1, $2, $4, '{owner}', '{APPLICANT_EMP}', '{ORG}', '신청자', '조직', $3::text::timestamptz)
         RETURNING id"
    ))
    .bind(receipt)
    .bind(kind)
    .bind(at)
    .bind(format!("신청 {receipt}"))
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn step(pool: &PgPool, request: Uuid, status: &str, acted: bool, required_org: Option<&str>) {
    sqlx::query(&format!(
        "INSERT INTO approval_steps (request_id, ordinal, label, account_id, employee_id, required_org_id, name, status, acted_by)
         VALUES ($1, 1, '검토 단계', '{REVIEWER}', '{REVIEWER_EMP}', $2::uuid, '검토자', $3::approval_step_status, $4::uuid)"
    ))
    .bind(request)
    .bind(required_org)
    .bind(status)
    .bind(acted.then_some(REVIEWER))
    .execute(pool)
    .await
    .unwrap();
}

fn page(value: &ax_approval::approvals::ApprovalPage) -> Value {
    serde_json::to_value(value).unwrap()
}

#[sqlx::test]
async fn pending_and_processed_follow_assigned_steps(pool: PgPool) {
    setup(&pool).await;
    // 대기 22건(1초 간격), 다른 조직 사원만 결재할 수 있는 1건, 처리한 1건.
    let mut pending = Vec::new();
    for n in 1..=22 {
        let at = format!("2001-01-01T00:00:{n:02}.123456Z");
        let id = request(&pool, n, REQUESTER, "purchase", &at).await;
        step(&pool, id, "PENDING", false, None).await;
        pending.push(id);
    }
    let foreign = request(&pool, 100, REQUESTER, "purchase", "2001-02-01T00:00:00Z").await;
    step(&pool, foreign, "PENDING", false, Some(OTHER_ORG)).await;
    let done = request(&pool, 101, REQUESTER, "purchase", "2001-03-01T00:00:00Z").await;
    step(&pool, done, "APPROVED", true, Some(ORG)).await;
    let reviewer = actor(REVIEWER, "EDUCATION_REVIEWER");

    let first = list(
        &pool,
        &reviewer,
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert!(first.has_next);
    assert_eq!(first.rows.len(), 20);
    assert_eq!(first.rows[0].id, pending[21]);
    assert_eq!(
        page(&first)["rows"][0],
        json!({
            "id": pending[21],
            "receipt": "AX-00000022",
            "status": "PENDING",
            "rowVersion": 1,
            "kind": "purchase",
            "title": "신청 22",
            "applicant": "신청자",
            "organization": "조직",
            "submittedAt": "2001-01-01T00:00:22.123Z",
            "currentStep": "검토 단계",
        })
    );
    let second = list(
        &pool,
        &reviewer,
        ApprovalBox::Pending,
        2,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert!(!second.has_next);
    assert_eq!(
        second.rows.iter().map(|r| r.id).collect::<Vec<_>>(),
        vec![pending[1], pending[0]]
    );
    let preview = list(
        &pool,
        &reviewer,
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Three,
    )
    .await
    .unwrap();
    assert!(preview.has_next);
    assert_eq!(preview.rows.len(), 3);

    let processed = list(
        &pool,
        &reviewer,
        ApprovalBox::Processed,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert_eq!(
        page(&processed),
        json!({ "rows": [{
            "id": done, "receipt": "AX-00000101", "status": "PENDING", "rowVersion": 1, "kind": "purchase",
            "title": "신청 101", "applicant": "신청자", "organization": "조직",
            "submittedAt": "2001-03-01T00:00:00.000Z", "currentStep": null,
        }], "hasNext": false })
    );
    // 사원이 연결되지 않은 결재자는 빈 목록이다.
    let loose = list(
        &pool,
        &actor(LOOSE, "EDUCATION_REVIEWER"),
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert_eq!(page(&loose), json!({ "rows": [], "hasNext": false }));
}

#[sqlx::test]
async fn mine_lists_owned_kinds_only(pool: PgPool) {
    setup(&pool).await;
    let purchase = request(&pool, 1, REQUESTER, "purchase", "2001-01-01T00:00:00Z").await;
    let education = request(&pool, 2, REQUESTER, "education", "2001-01-02T00:00:00Z").await;
    let other = request(&pool, 3, REQUESTER, "other", "2001-01-03T00:00:00Z").await;
    let admin_owned = request(&pool, 4, ADMIN, "education", "2001-01-04T00:00:00Z").await;
    let ids = |page: ax_approval::approvals::ApprovalPage| {
        page.rows.into_iter().map(|r| r.id).collect::<Vec<_>>()
    };
    // 구매 요청자는 purchase 유형만 본다(education.draft가 없다).
    let mine = list(
        &pool,
        &actor(REQUESTER, "PURCHASE_REQUESTER"),
        ApprovalBox::Mine,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert_eq!(ids(mine), vec![purchase]);
    let mine = list(
        &pool,
        &actor(ADMIN, "HR_ADMIN"),
        ApprovalBox::Mine,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap();
    assert_eq!(ids(mine), vec![admin_owned]);
    let _ = (education, other);
}

#[sqlx::test]
async fn list_rejects_like_ts(pool: PgPool) {
    setup(&pool).await;
    let buyer = actor(BUYER, "PURCHASER");
    let problem = list(
        &pool,
        &buyer,
        ApprovalBox::Mine,
        1,
        ApprovalPageSize::Twenty,
    )
    .await
    .unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "신청 조회 권한이 없습니다.")
    );
    let problem = list(
        &pool,
        &buyer,
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Three,
    )
    .await
    .unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "이 작업을 수행할 권한이 없습니다.")
    );
    let mut stale = actor(REVIEWER, "EDUCATION_REVIEWER");
    stale.authz_version = 2;
    let problem = list(
        &pool,
        &stale,
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Three,
    )
    .await
    .unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "현재 업무 권한을 확인하세요.")
    );
    // JS Date 범위 밖 제출 시각은 TS toISOString RangeError처럼 500이다.
    let broken = request(&pool, 9, REQUESTER, "purchase", "280000-01-01T00:00:00Z").await;
    step(&pool, broken, "PENDING", false, None).await;
    let problem = list(
        &pool,
        &actor(REVIEWER, "EDUCATION_REVIEWER"),
        ApprovalBox::Pending,
        1,
        ApprovalPageSize::Three,
    )
    .await
    .unwrap_err();
    assert_eq!(problem.status.as_u16(), 500);
}

async fn draft(pool: &PgPool, owner: &str, course: Option<&str>, at: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO education_drafts (owner_id, course_id, reason, updated_at)
         VALUES ($1::uuid, $2, '사유', $3::text::timestamptz) RETURNING id",
    )
    .bind(owner)
    .bind(course)
    .bind(at)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test]
async fn latest_draft_skips_submitted_drafts(pool: PgPool) {
    setup(&pool).await;
    sqlx::query("INSERT INTO education_courses (id, code, name) VALUES ('c1', 'EDU-1', '과정')")
        .execute(&pool)
        .await
        .unwrap();
    let admin = actor(ADMIN, "HR_ADMIN");
    assert_eq!(latest_draft(&pool, &admin).await.unwrap(), None);
    let older = draft(&pool, ADMIN, Some("c1"), "2001-01-01T00:00:00Z").await;
    let latest = draft(&pool, ADMIN, None, "2001-01-02T00:00:00.999999Z").await;
    let submitted = draft(&pool, ADMIN, Some("c1"), "2001-01-03T00:00:00Z").await;
    let approval = request(&pool, 1, ADMIN, "education", "2001-01-03T00:00:00Z").await;
    sqlx::query(
        "INSERT INTO education_submissions (approval_id, draft_id, course_id, course_code, course_name, reason)
         VALUES ($1, $2, 'c1', 'EDU-1', '과정', '사유')",
    )
    .bind(approval)
    .bind(submitted)
    .execute(&pool)
    .await
    .unwrap();
    let summary = latest_draft(&pool, &admin).await.unwrap();
    assert_eq!(
        serde_json::to_value(summary).unwrap(),
        json!({ "id": latest, "rowVersion": 1, "updatedAt": "2001-01-02T00:00:00.999Z", "course": null, "status": "DRAFT" })
    );
    sqlx::query("DELETE FROM education_drafts WHERE id = $1")
        .bind(latest)
        .execute(&pool)
        .await
        .unwrap();
    let summary = latest_draft(&pool, &admin).await.unwrap().unwrap();
    assert_eq!(summary.id, older);
    assert_eq!(
        serde_json::to_value(summary.course).unwrap(),
        json!({ "id": "c1", "code": "EDU-1", "name": "과정" })
    );
}

#[sqlx::test]
async fn latest_draft_rejects_like_ts(pool: PgPool) {
    setup(&pool).await;
    let problem = latest_draft(&pool, &actor(BUYER, "PURCHASER"))
        .await
        .unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, "내 신청함 접근 권한이 없습니다")
    );
    let mut stale = actor(ADMIN, "HR_ADMIN");
    stale.authz_version = 2;
    let changed = "내 신청함 접근 권한이 변경되었습니다";
    let problem = latest_draft(&pool, &stale).await.unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, changed)
    );
    // 요청 시점에는 권한이 있었지만 현재 역할 정책에 education.draft가 없다.
    let problem = latest_draft(&pool, &actor(BUYER, "HR_ADMIN"))
        .await
        .unwrap_err();
    assert_eq!(
        (problem.status.as_u16(), problem.message.as_str()),
        (403, changed)
    );
    let broken = draft(&pool, ADMIN, None, "280000-01-01T00:00:00Z").await;
    let problem = latest_draft(&pool, &actor(ADMIN, "HR_ADMIN"))
        .await
        .unwrap_err();
    assert_eq!(problem.status.as_u16(), 500);
    let _ = broken;
}

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::disallowed_methods)]

//! 재인가 쓰기와 advisory lock. TS `packages/server/approvals/service.ts` `approvalActor`(:62-79),
//! `has`/`requireGrant`(:80-89), `approvalWrite`(:90-111)와 같게 동작하는지 본다.
//! SHA-256 키 벡터는 `scripts/lock-vectors.mjs`가 TS 식으로 만든 값이다.

use std::{
    collections::BTreeSet,
    fs,
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command, lock,
    write::{self, RowLock},
};
use axum::{
    Extension, Json, Router,
    body::Body,
    extract::State,
    http::{Request, StatusCode},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

// ---------- SHA-256 키 ----------

#[derive(Deserialize)]
struct LockVector {
    name: String,
    input: String,
    // 문자열 잠금(form "hashtextextended")은 키를 DB가 계산해 없다. 입력 문자열은 각 모듈 시험이 대조한다.
    form: Option<String>,
    key: Option<String>,
    // 문자열을 파라미터로 넘기는 잠금(recruiting, work-calendar)의 TS 식 원문. 그때 input은 가상 값으로 채운 문자열이다.
    template: Option<String>,
}

#[test]
fn sha256_key_matches_ts_vectors() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lock-vectors.json");
    let vectors: Vec<LockVector> =
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    assert_eq!(vectors.len(), 15);
    for name in [
        "employee.batch",
        "employee.batch bigint",
        "export",
        "empty",
        "korean",
    ] {
        assert!(vectors.iter().any(|v| v.name == name), "{name}");
    }
    let (text, hashed): (Vec<_>, Vec<_>) = vectors
        .into_iter()
        .partition(|v| v.form.as_deref() == Some("hashtextextended"));
    assert_eq!(text.len(), 8);
    assert!(
        text.iter()
            .all(|v| v.key.is_none() && (v.template.is_some() || v.input == v.name))
    );
    assert_eq!(text.iter().filter(|v| v.template.is_some()).count(), 5);
    assert_eq!(hashed.len(), 7);
    assert_eq!(
        hashed
            .iter()
            .filter(|v| v.form.as_deref() == Some("bigint"))
            .count(),
        1
    );
    for v in hashed {
        let expected: i64 = v.key.as_deref().unwrap().parse().unwrap();
        assert_eq!(lock::sha256_key(&v.input), expected, "{}", v.name);
    }
}

// ---------- 권한 판정 ----------

/// 시험용 역할 정책. 실제 서버는 `ax_auth::policy::for_role`을 넘긴다(커널은 ax-auth에 의존하지 않는다).
fn policy(role_code: &str) -> BTreeSet<Permission> {
    match role_code {
        "SALES_MANAGER" => BTreeSet::from([Permission::SalesManage, Permission::ProjectsManage]),
        "FINANCE_MANAGER" => BTreeSet::from([Permission::FinanceManage, Permission::AssetsManage]),
        _ => BTreeSet::new(),
    }
}

fn session(permissions: &[Permission]) -> Actor {
    Actor {
        actor_id: Uuid::new_v4(),
        user_id: "kernel-test-user".to_owned(),
        session_id: "kernel-test-session".to_owned(),
        role_code: "SALES_MANAGER".to_owned(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        permissions: permissions.iter().copied().collect(),
        authz_version: 3,
        correlation_id: Uuid::new_v4(),
    }
}

/// TS `has`: 요청 시점 권한(`can(ctx, p)`)과 현재 역할 정책이 모두 있어야 한다.
#[test]
fn has_requires_session_and_current_role_policy() {
    let session = session(&[Permission::ProjectsManage, Permission::FinanceManage]);
    let mut current = session.clone();
    current.permissions = policy("SALES_MANAGER");
    assert!(write::has(&session, &current, Permission::ProjectsManage));
    assert!(!write::has(&session, &current, Permission::FinanceManage)); // 현재 역할에 없음
    assert!(!write::has(&session, &current, Permission::SalesManage)); // 요청 시점에 없음

    let problem = write::require_grant(&session, &current, Permission::SalesManage).unwrap_err();
    assert_eq!(problem.status, StatusCode::FORBIDDEN);
    assert_eq!(problem.code, "FORBIDDEN");
    assert_eq!(problem.message, "이 작업을 수행할 권한이 없습니다.");
    write::require_grant(&session, &current, Permission::ProjectsManage).unwrap();
}

// ---------- DB ----------

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용하고 업무 계정 하나를 만든다.
async fn setup(pool: &PgPool) -> Actor {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal = read_json(&dir.join("meta/_journal.json"));
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query("CREATE TABLE kernel_things (id uuid PRIMARY KEY, title text NOT NULL)")
        .execute(pool)
        .await
        .unwrap();
    let actor_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app_users (issuer, subject, role_code, data_scope, authz_version)
         VALUES ('kernel-test', 'write-actor', 'SALES_MANAGER', 'ALL', 3) RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let mut actor = session(&[Permission::SalesManage, Permission::ProjectsManage]);
    actor.actor_id = actor_id;
    actor
}

const OPERATION: &str = "projects.project";

async fn count(pool: &PgPool, sql: &str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

// actor_id, correlation_id, action, outcome, subject_ids, changed_fields, source
type AuditRow = (Option<Uuid>, Uuid, String, String, Value, Value, String);

async fn audits(pool: &PgPool) -> Vec<AuditRow> {
    sqlx::query_as(
        "SELECT actor_id, correlation_id, action, outcome, subject_ids, changed_fields, source
         FROM audit_events ORDER BY outcome",
    )
    .fetch_all(pool)
    .await
    .unwrap()
}

/// TS `writeAudit(ctx, operation, outcome, [])`가 쓰는 실패 감사 한 행.
fn failure_row(actor: &Actor, outcome: &str) -> AuditRow {
    (
        Some(actor.actor_id),
        actor.correlation_id,
        OPERATION.to_owned(),
        outcome.to_owned(),
        json!([]),
        json!([]),
        "web".to_owned(),
    )
}

async fn insert_thing(tx: &mut ax_kernel::db::Tx, title: &str) -> Result<Uuid, ApiProblem> {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO kernel_things (id, title) VALUES ($1, $2)")
        .bind(id)
        .bind(title)
        .execute(&mut **tx)
        .await
        .map_err(|_| ApiProblem::internal())?;
    Ok(id)
}

/// 다른 연결에서 TS SQL 그대로 같은 키를 잡아 본다. 다른 트랜잭션이 잡고 있으면 false.
async fn ts_lock_free(pool: &PgPool, key: &str) -> bool {
    sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(key)
        .fetch_one(pool)
        .await
        .unwrap()
}

/// TS employees/service.ts: `SELECT pg_advisory_xact_lock(${advisoryKey})`. node-postgres는 BigInt를 문자열
/// 파라미터로 보내고 DB가 bigint로 읽는다. 다른 연결에서 그 형태 그대로 잡아 본다.
async fn ts_bigint_lock_free(pool: &PgPool, key: i64) -> bool {
    sqlx::query_scalar("SELECT pg_try_advisory_xact_lock($1::text::bigint)")
        .bind(key.to_string())
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test]
async fn xact_key_holds_ts_bigint_key_until_commit(pool: PgPool) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/lock-vectors.json");
    let vectors: Vec<LockVector> =
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let vector = vectors
        .iter()
        .find(|v| v.form.as_deref() == Some("bigint"))
        .unwrap();
    let key = lock::sha256_key(&vector.input);
    assert_eq!(key.to_string(), vector.key.as_deref().unwrap());
    let mut tx = pool.begin().await.unwrap();
    lock::xact_key(&mut tx, key).await.unwrap();
    assert!(!ts_bigint_lock_free(&pool, key).await);
    assert!(ts_bigint_lock_free(&pool, key.wrapping_add(1)).await);
    tx.commit().await.unwrap();
    assert!(ts_bigint_lock_free(&pool, key).await);
}

#[sqlx::test]
async fn xact_text_holds_ts_sql_key_until_commit(pool: PgPool) {
    setup(&pool).await;
    let key = "work-calendar:가상 조직";
    let mut tx = pool.begin().await.unwrap();
    lock::xact_text(&mut tx, key).await.unwrap();
    assert!(!ts_lock_free(&pool, key).await);
    assert!(ts_lock_free(&pool, "work-calendar:다른 조직").await);
    tx.commit().await.unwrap();
    assert!(ts_lock_free(&pool, key).await);
}

/// 잠금 키는 TS가 쓰는 actorId 문자열(Postgres uuid의 text 형식, 소문자와 하이픈)이다.
#[sqlx::test]
async fn actor_lock_uses_ts_actor_id_text(pool: PgPool) {
    let actor = setup(&pool).await;
    let ts_text: String = sqlx::query_scalar("SELECT id::text FROM app_users WHERE id = $1")
        .bind(actor.actor_id)
        .fetch_one(&pool)
        .await
        .unwrap();
    let (other, key) = (&pool, &ts_text);
    let (held, upper_free) = write::authorized_write(
        &pool,
        &actor,
        policy,
        OPERATION,
        &[Permission::ProjectsManage],
        |tx, _current| async move {
            let held = !ts_lock_free(other, key).await;
            let upper_free = ts_lock_free(other, &key.to_uppercase()).await;
            (tx, Ok((held, upper_free)))
        },
    )
    .await
    .unwrap();
    assert!(held, "TS와 같은 키를 잡고 있어야 한다");
    assert!(upper_free, "대문자 문자열은 다른 키다");
    assert!(ts_lock_free(&pool, &ts_text).await, "커밋 후 풀린다");
}

/// 같은 요청 ID의 동시 명령 두 개: 잠금으로 직렬화되어 업무 함수는 한 번만 실행되고,
/// 뒤 요청은 저장 결과를 돌려받는다(PK 위반 500이 아니다).
#[sqlx::test]
async fn concurrent_same_key_commands_run_business_once(pool: PgPool) {
    let actor = setup(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    let payload = json!({ "requestId": request_id, "title": "동시 요청" });
    let runs = AtomicUsize::new(0);
    let (request_id, payload, runs) = (&request_id, &payload, &runs);
    let send = || {
        write::authorized_write(
            &pool,
            &actor,
            policy,
            OPERATION,
            &[Permission::ProjectsManage],
            move |tx, current| async move {
                command::run(
                    tx,
                    &current,
                    OPERATION,
                    request_id,
                    payload,
                    &["title"],
                    |mut tx| async move {
                        runs.fetch_add(1, Ordering::SeqCst);
                        // 다른 요청이 잠금 앞에서 기다리도록 시간을 둔다.
                        tokio::time::sleep(Duration::from_millis(300)).await;
                        let id = insert_thing(&mut tx, "동시 요청").await;
                        (tx, id.map(|id| json!({ "id": id })))
                    },
                )
                .await
            },
        )
    };
    let (first, second) = tokio::join!(send(), send());
    let first = first.unwrap();
    assert_eq!(second.unwrap(), first);
    assert_eq!(runs.load(Ordering::SeqCst), 1);
    assert_eq!(count(&pool, "SELECT count(*) FROM kernel_things").await, 1);
    assert_eq!(
        count(&pool, "SELECT count(*) FROM command_results").await,
        1
    );
    let rows = audits(&pool).await;
    assert_eq!(rows.len(), 1, "성공 감사 1건, 실패 감사 없음");
    assert_eq!(rows[0].3, "SUCCESS");
    assert_eq!(rows[0].4, json!([first["id"]]));
}

/// 클로저는 재조회한 현재 계정을 받고, 성공하면 커밋한다.
#[sqlx::test]
async fn closure_gets_reloaded_actor_and_commits(pool: PgPool) {
    let actor = setup(&pool).await;
    let org_id: Uuid = sqlx::query_scalar(
        "INSERT INTO organizations (code, name) VALUES ('K-WRITE', '가상 조직') RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query("UPDATE app_users SET data_scope = 'ORG', org_id = $2 WHERE id = $1")
        .bind(actor.actor_id)
        .bind(org_id)
        .execute(&pool)
        .await
        .unwrap();
    let current = write::authorized_write(
        &pool,
        &actor,
        policy,
        OPERATION,
        &[],
        |mut tx, current| async move {
            let inserted = insert_thing(&mut tx, "커밋").await;
            (tx, inserted.map(|_| current))
        },
    )
    .await
    .unwrap();
    assert_eq!(current.actor_id, actor.actor_id);
    assert_eq!(current.correlation_id, actor.correlation_id);
    assert_eq!(current.data_scope, DataScope::Org);
    assert_eq!(current.org_id, Some(org_id));
    assert_eq!(current.permissions, policy("SALES_MANAGER"));
    assert_eq!(count(&pool, "SELECT count(*) FROM kernel_things").await, 1);
    assert!(audits(&pool).await.is_empty(), "성공 감사는 업무 쪽 몫이다");
}

/// 쓰기를 시도해 403/404를 받는지, 실패 감사가 한 행인지 본다. 클로저가 실행되면 실패다.
async fn denied(pool: &PgPool, actor: &Actor, required: &[Permission]) -> ApiProblem {
    write::authorized_write(
        pool,
        actor,
        policy,
        OPERATION,
        required,
        |tx, _| async move { (tx, Ok::<(), ApiProblem>(())) },
    )
    .await
    .expect_err("재인가가 실패해야 한다")
}

#[sqlx::test]
async fn changed_authz_version_is_403_with_denied_audit(pool: PgPool) {
    let actor = setup(&pool).await;
    sqlx::query("UPDATE app_users SET authz_version = 4 WHERE id = $1")
        .bind(actor.actor_id)
        .execute(&pool)
        .await
        .unwrap();
    let problem = denied(&pool, &actor, &[Permission::ProjectsManage]).await;
    assert_eq!(problem.status, StatusCode::FORBIDDEN);
    assert_eq!(problem.code, "FORBIDDEN");
    assert_eq!(problem.message, "현재 업무 권한을 확인하세요.");
    assert_eq!(audits(&pool).await, [failure_row(&actor, "DENIED")]);
}

#[sqlx::test]
async fn inactive_or_missing_account_is_403(pool: PgPool) {
    let actor = setup(&pool).await;
    sqlx::query("UPDATE app_users SET active = 0 WHERE id = $1")
        .bind(actor.actor_id)
        .execute(&pool)
        .await
        .unwrap();
    let problem = denied(&pool, &actor, &[]).await;
    assert_eq!(problem.status, StatusCode::FORBIDDEN);
    assert_eq!(problem.message, "현재 업무 권한을 확인하세요.");

    let mut missing = actor.clone();
    missing.actor_id = Uuid::new_v4();
    let problem = denied(&pool, &missing, &[]).await;
    assert_eq!(problem.message, "현재 업무 권한을 확인하세요.");
    assert_eq!(
        audits(&pool).await,
        [
            failure_row(&actor, "DENIED"),
            failure_row(&missing, "DENIED")
        ]
    );
}

/// 역할이 바뀌어 현재 정책에 권한이 없으면 403(권한 버전이 같아도).
#[sqlx::test]
async fn role_change_without_permission_is_403(pool: PgPool) {
    let actor = setup(&pool).await;
    sqlx::query("UPDATE app_users SET role_code = 'FINANCE_MANAGER' WHERE id = $1")
        .bind(actor.actor_id)
        .execute(&pool)
        .await
        .unwrap();
    let problem = denied(&pool, &actor, &[Permission::ProjectsManage]).await;
    assert_eq!(problem.status, StatusCode::FORBIDDEN);
    assert_eq!(problem.message, "이 작업을 수행할 권한이 없습니다.");
    assert_eq!(audits(&pool).await, [failure_row(&actor, "DENIED")]);
}

#[sqlx::test]
async fn session_without_permission_is_403(pool: PgPool) {
    let mut actor = setup(&pool).await;
    actor.permissions = BTreeSet::from([Permission::SalesManage]);
    let problem = denied(&pool, &actor, &[Permission::ProjectsManage]).await;
    assert_eq!(problem.message, "이 작업을 수행할 권한이 없습니다.");
    assert_eq!(audits(&pool).await, [failure_row(&actor, "DENIED")]);
}

/// 클로저 오류: 업무 행과 트랜잭션 안 감사는 롤백되고 실패 감사만 남는다.
/// 403/404는 DENIED, 그 밖(409 등)은 FAILED(approvals/service.ts:99-107).
#[sqlx::test]
async fn closure_error_rolls_back_and_leaves_failure_audit(pool: PgPool) {
    let actor = setup(&pool).await;
    let cases = [
        (
            ApiProblem::conflict(
                "처리 상태가 바뀌었습니다. 다시 조회하세요.",
                "VERSION_CONFLICT",
            ),
            "FAILED",
        ),
        (ApiProblem::internal(), "FAILED"),
        (
            ApiProblem::not_found("신청서를 찾을 수 없습니다."),
            "DENIED",
        ),
        (
            ApiProblem::forbidden("이 작업을 수행할 권한이 없습니다."),
            "DENIED",
        ),
    ];
    let mut expected = Vec::new();
    for (error, outcome) in cases {
        let status = error.status;
        let problem = write::authorized_write(
            &pool,
            &actor,
            policy,
            OPERATION,
            &[Permission::ProjectsManage],
            move |mut tx, current| async move {
                if let Err(e) = insert_thing(&mut tx, "롤백될 행").await {
                    return (tx, Err(e));
                }
                let inside = AuditEvent::new(&current, "inside.tx", AuditOutcome::Success);
                if let Err(e) = audit::write(&mut tx, inside).await {
                    return (tx, Err(e));
                }
                (tx, Err::<(), _>(error))
            },
        )
        .await
        .unwrap_err();
        assert_eq!(problem.status, status);
        assert_eq!(count(&pool, "SELECT count(*) FROM kernel_things").await, 0);
        expected.push(outcome.to_owned());
        expected.sort();
        let outcomes: Vec<String> =
            sqlx::query_scalar("SELECT outcome FROM audit_events ORDER BY outcome")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(outcomes, expected, "{status}");
    }
    let rows = audits(&pool).await;
    assert_eq!(rows.len(), 4, "트랜잭션 안 감사는 남지 않는다");
    assert_eq!(rows[0], failure_row(&actor, "DENIED"));
    assert_eq!(rows[3], failure_row(&actor, "FAILED"));
}

/// 명령이 같은 키의 다른 본문으로 409를 내면 FAILED 감사가 남고 저장 결과는 그대로다.
#[sqlx::test]
async fn reused_key_inside_write_is_409_failed(pool: PgPool) {
    let actor = setup(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    let send = |title: &'static str| {
        let request_id = request_id.clone();
        let actor = actor.clone();
        let pool = pool.clone();
        async move {
            let payload = json!({ "title": title });
            write::authorized_write(
                &pool,
                &actor,
                policy,
                OPERATION,
                &[Permission::ProjectsManage],
                |tx, current| async move {
                    command::run(
                        tx,
                        &current,
                        OPERATION,
                        &request_id,
                        &payload,
                        &["title"],
                        |mut tx| async move {
                            let id = insert_thing(&mut tx, title).await;
                            (tx, id.map(|id| json!({ "id": id })))
                        },
                    )
                    .await
                },
            )
            .await
        }
    };
    send("가").await.unwrap();
    let problem = send("나").await.unwrap_err();
    assert_eq!(problem.status, StatusCode::CONFLICT);
    assert_eq!(problem.code, "IDEMPOTENCY_KEY_REUSED");
    assert_eq!(count(&pool, "SELECT count(*) FROM kernel_things").await, 1);
    let outcomes: Vec<String> =
        sqlx::query_scalar("SELECT outcome FROM audit_events ORDER BY outcome")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(outcomes, ["FAILED", "SUCCESS"]);
}

/// 같은 계정의 행을 다른 트랜잭션이 잠그고 있을 때 `RowLock::Unlocked` 재조회는 기다리지 않는다
/// (TS `approvalActor(tx, ctx)` 조회 경로는 잠금 없이 읽는다).
#[sqlx::test]
async fn reload_without_lock_does_not_wait_for_row_lock(pool: PgPool) {
    let actor = setup(&pool).await;
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app_users WHERE id = $1 FOR UPDATE")
        .bind(actor.actor_id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout = '200ms'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let current = write::reload(&mut tx, &actor, RowLock::Unlocked, policy)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(current.authz_version, 3);
    holder.rollback().await.unwrap();
}

#[sqlx::test]
async fn reload_reads_current_account_at_each_lock_level(pool: PgPool) {
    let actor = setup(&pool).await;
    for lock in [
        RowLock::Unlocked,
        RowLock::Share,
        RowLock::NoKeyUpdate,
        RowLock::Update,
    ] {
        let mut tx = pool.begin().await.unwrap();
        let current = write::reload(&mut tx, &actor, lock, policy)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(current.role_code, "SALES_MANAGER");
        assert_eq!(current.authz_version, 3);
        assert_eq!(current.permissions, policy("SALES_MANAGER"));
        tx.rollback().await.unwrap();
    }
    sqlx::query("UPDATE app_users SET active = 0 WHERE id = $1")
        .bind(actor.actor_id)
        .execute(&pool)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    assert!(
        write::reload(&mut tx, &actor, RowLock::Update, policy)
            .await
            .unwrap()
            .is_none()
    );
}

/// TS `approvalActor`는 `app_users.data_scope`(제약 없는 varchar(20))를 그대로 통과시킨다.
/// 요청 시점 `context::resolve`(TS `contextFromRow`)만 ALL/ORG/SELF 밖을 403으로 막는다.
#[sqlx::test]
async fn unknown_data_scope_passes_through_like_ts(pool: PgPool) {
    let actor = setup(&pool).await;
    for (stored, expected) in [
        ("REGION", DataScope::Unsupported),
        ("org", DataScope::Unsupported),
        ("ORG_TREE", DataScope::OrgTree),
        ("CUSTOM", DataScope::Custom),
    ] {
        sqlx::query("UPDATE app_users SET data_scope = $2 WHERE id = $1")
            .bind(actor.actor_id)
            .bind(stored)
            .execute(&pool)
            .await
            .unwrap();
        let scope = write::authorized_write(
            &pool,
            &actor,
            policy,
            OPERATION,
            &[Permission::ProjectsManage],
            |tx, current| async move { (tx, Ok(current.data_scope)) },
        )
        .await
        .unwrap();
        assert_eq!(scope, expected, "{stored}");
        // TS 문자열 비교처럼 알려진 범위와 같지 않다.
        if expected == DataScope::Unsupported {
            for known in [DataScope::All, DataScope::Org, DataScope::SelfOnly] {
                assert_ne!(scope, known);
            }
        }
    }
    assert!(audits(&pool).await.is_empty());
}

// ---------- axum 핸들러 ----------

/// 모듈 핸들러 형태: `authorized_write` 안에서 `command::run`을 부른다.
/// 라우터에 등록되려면 Future가 Send여야 하므로 이 파일이 컴파일되는 것이 Send 증명이다.
async fn create_thing(
    State(pool): State<PgPool>,
    Extension(actor): Extension<Actor>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiProblem> {
    let request_id = body["requestId"].as_str().unwrap_or_default().to_owned();
    let title = body["title"].as_str().unwrap_or_default().to_owned();
    let result = write::authorized_write(
        &pool,
        &actor,
        policy,
        OPERATION,
        &[Permission::ProjectsManage],
        |tx, current| async move {
            command::run(
                tx,
                &current,
                OPERATION,
                &request_id,
                &body,
                &["title"],
                |mut tx| async move {
                    let id = insert_thing(&mut tx, &title).await;
                    (tx, id.map(|id| json!({ "id": id })))
                },
            )
            .await
        },
    )
    .await?;
    Ok(Json(result))
}

#[sqlx::test]
async fn axum_handler_runs_authorized_command(pool: PgPool) {
    let actor = setup(&pool).await;
    let router = Router::new()
        .route("/api/kernel-things", post(create_thing))
        .layer(Extension(actor))
        .with_state(pool.clone());
    let body = json!({ "requestId": Uuid::new_v4().to_string(), "title": "핸들러" });
    let mut results = Vec::new();
    for _ in 0..2 {
        let request = Request::builder()
            .method("POST")
            .uri("/api/kernel-things")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = router.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 1 << 16)
            .await
            .unwrap();
        results.push(serde_json::from_slice::<Value>(&bytes).unwrap());
    }
    assert_eq!(results[0], results[1], "재전송은 저장 결과");
    assert_eq!(count(&pool, "SELECT count(*) FROM kernel_things").await, 1);
}

/// TS `approvalActor(tx, ctx)` 조회 경로: 잠그지 않고 다시 읽어 현재 계정을 돌려준다.
/// 권한 버전이 요청 시점과 다르거나 계정이 비활성이면 403 "현재 업무 권한을 확인하세요.".
#[sqlx::test]
async fn approval_actor_reloads_without_lock_and_checks_authz_version(pool: PgPool) {
    let actor = setup(&pool).await;
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app_users WHERE id = $1 FOR UPDATE")
        .bind(actor.actor_id)
        .execute(&mut *holder)
        .await
        .unwrap();
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL lock_timeout = '200ms'")
        .execute(&mut *tx)
        .await
        .unwrap();
    let current = write::approval_actor(&mut tx, &actor, policy)
        .await
        .unwrap();
    assert_eq!(current.actor_id, actor.actor_id);
    assert_eq!(current.permissions, policy("SALES_MANAGER"));
    tx.rollback().await.unwrap();
    holder.rollback().await.unwrap();

    for change in [
        "UPDATE app_users SET authz_version = 4 WHERE id = $1",
        "UPDATE app_users SET authz_version = 3, active = 0 WHERE id = $1",
    ] {
        sqlx::query(change)
            .bind(actor.actor_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        let problem = write::approval_actor(&mut tx, &actor, policy)
            .await
            .unwrap_err();
        assert_eq!(problem.status, StatusCode::FORBIDDEN, "{change}");
        assert_eq!(problem.code, "FORBIDDEN");
        assert_eq!(problem.message, "현재 업무 권한을 확인하세요.");
    }
}

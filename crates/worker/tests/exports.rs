#![allow(clippy::unwrap_used, clippy::expect_used)]
//! 출력 Worker 시험(Task 9.1 Step 5). 시험마다 `#[sqlx::test]`가 만든 빈 DB에 저장소의 마이그레이션 전체를
//! 적용하고 가상 조직, 사원, 계정을 넣는다. 렌더러는 Chromium 없이 행 JSON을 파일로 쓰는 대역이다.

use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use ax_groupware::storage::FsStorage;
use ax_kernel::lock::sha256_key;
use ax_server::migrate;
use ax_worker::{
    exports::{BoxFuture, Config, Exporter, Hook, Point, RenderJob, Renderer, Step, retry_delay},
    periodic::{self, LEADER_KEY, Periodic},
    render::RenderError,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgPool, postgres::PgPoolOptions};
use time::OffsetDateTime;
use tokio::sync::Notify;
use uuid::Uuid;

const REPO_MIGRATIONS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../db/migrations");

// ---------- 렌더러 대역과 훅 ----------

/// 훅이나 렌더러가 멈춘 지점. `reached`는 멈췄다는 신호, `release`는 계속하라는 신호다(Notify 허가가 남아 순서와 무관하다).
#[derive(Default)]
struct Gate {
    reached: Notify,
    release: Notify,
}

impl Gate {
    async fn pause(&self) {
        self.reached.notify_one();
        self.release.notified().await;
    }

    async fn wait_reached(&self) {
        tokio::time::timeout(Duration::from_secs(30), self.reached.notified())
            .await
            .expect("gate not reached");
    }

    fn release(&self) {
        self.release.notify_one();
    }
}

#[derive(Clone)]
enum Act {
    Ok,
    Transient,
    Invalid,
    Wait(Arc<Gate>),
}

struct Fake {
    calls: AtomicUsize,
    script: StdMutex<VecDeque<Act>>,
}

impl Fake {
    fn new(acts: Vec<Act>) -> Arc<Self> {
        Arc::new(Self {
            calls: AtomicUsize::new(0),
            script: StdMutex::new(acts.into()),
        })
    }

    fn calls(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl Renderer for Fake {
    fn render<'a>(&'a self, job: RenderJob<'a>) -> BoxFuture<'a, Result<(), RenderError>> {
        let act = self.script.lock().unwrap().pop_front().unwrap_or(Act::Ok);
        self.calls.fetch_add(1, Ordering::SeqCst);
        let body = json!({
            "rows": job.rows,
            "snapshotAt": job.snapshot_at,
            "email": job.columns.email,
            "salary": job.columns.salary,
        })
        .to_string();
        let path = job.path.to_path_buf();
        Box::pin(async move {
            match act {
                Act::Ok => {}
                Act::Transient => {
                    return Err(RenderError::Transient(anyhow::anyhow!("chromium crashed")));
                }
                Act::Invalid => return Err(RenderError::Invalid(anyhow::anyhow!("bad rows"))),
                Act::Wait(gate) => gate.pause().await,
            }
            tokio::fs::write(path, body).await.unwrap();
            Ok(())
        })
    }
}

fn crash_at(point: Point) -> Hook {
    Arc::new(move |reached| {
        Box::pin(async move {
            if reached == point {
                Step::Crash
            } else {
                Step::Continue
            }
        })
    })
}

fn pause_at(point: Point, gate: Arc<Gate>) -> Hook {
    Arc::new(move |reached| {
        let gate = Arc::clone(&gate);
        Box::pin(async move {
            if reached == point {
                gate.pause().await;
            }
            Step::Continue
        })
    })
}

fn config() -> Config {
    Config {
        pause_after: 100,
        ..Config::default()
    }
}

fn with_hook(hook: Hook) -> Config {
    Config {
        hook: Some(hook),
        ..config()
    }
}

// ---------- DB와 저장소 준비 ----------

struct Env {
    pool: PgPool,
    root: PathBuf,
    admin: Uuid,
    manager: Uuid,
    org_a: Uuid,
    org_b: Uuid,
    employees_a: Vec<Uuid>,
    employee_b: Uuid,
}

impl Env {
    fn exporter(&self, renderer: Arc<Fake>, config: Config) -> Exporter {
        Exporter::new(self.pool.clone(), self.root.clone(), renderer, config)
    }

    async fn finish(self) {
        let _ = fs::remove_dir_all(&self.root);
        self.pool.close().await;
    }
}

/// Windows canonicalize의 `\\?\`를 뗀 실제 경로(FsStorage가 realpath와 같은지 본다).
fn real(path: &Path) -> PathBuf {
    let canonical = fs::canonicalize(path).unwrap();
    let text = canonical.to_str().unwrap();
    PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text))
}

fn storage_root() -> PathBuf {
    let root = std::env::temp_dir().join(format!("ax-worker-{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let root = real(&root);
    fs::write(root.join(".ax-storage-marker"), b"").unwrap();
    root
}

async fn own_pool(pool: &PgPool) -> PgPool {
    PgPoolOptions::new()
        .max_connections(12)
        .connect_with((*pool.connect_options()).clone())
        .await
        .unwrap()
}

async fn seed(pool: &PgPool) -> Env {
    let org_a: Uuid = sqlx::query_scalar(
        "INSERT INTO organizations (code, name) VALUES ('T-A', '가상조직A') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let org_b: Uuid = sqlx::query_scalar(
        "INSERT INTO organizations (code, name) VALUES ('T-B', '가상조직B') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let mut employees_a = Vec::new();
    for index in 1..=3 {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO employees (employee_no, name, org_id, hire_date, email)
             VALUES ($1, $2, $3, '2020-01-01', $4) RETURNING id",
        )
        .bind(format!("T{index:03}"))
        .bind(format!("가상사원{index:02}"))
        .bind(org_a)
        .bind(format!("t{index}@example.test"))
        .fetch_one(pool)
        .await
        .unwrap();
        employees_a.push(id);
    }
    employees_a.sort();
    let employee_b: Uuid = sqlx::query_scalar(
        "INSERT INTO employees (employee_no, name, org_id, hire_date, email)
         VALUES ('T900', '가상사원90', $1, '2021-01-01', 't90@example.test') RETURNING id",
    )
    .bind(org_b)
    .fetch_one(pool)
    .await
    .unwrap();
    let user = |subject: &'static str, role: &'static str, scope: &'static str| {
        sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO app_users (issuer, subject, org_id, role_code, data_scope)
             VALUES ('test', $1, $2, $3, $4) RETURNING id",
        )
        .bind(subject)
        .bind(org_a)
        .bind(role)
        .bind(scope)
        .fetch_one(pool)
    };
    let admin = user("admin", "HR_ADMIN", "ALL").await.unwrap();
    let manager = user("manager", "ORG_MANAGER", "ORG").await.unwrap();
    Env {
        pool: pool.clone(),
        root: storage_root(),
        admin,
        manager,
        org_a,
        org_b,
        employees_a,
        employee_b,
    }
}

/// 마이그레이션은 한 트랜잭션에 잠금을 많이 잡으므로 시험 DB 여럿에 동시에 적용하면 공유 메모리가 모자란다.
/// 한 번에 하나씩 적용한다.
static MIGRATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn run_migrations(pool: &PgPool, dir: &Path) -> anyhow::Result<usize> {
    let _one = MIGRATE.lock().await;
    migrate::run(pool, dir).await
}

/// 빈 DB에 마이그레이션 전체를 적용하고 출력 소유자를 rust로 바꾼다(인수 뒤 상태).
async fn setup(pool: PgPool) -> Env {
    let pool = own_pool(&pool).await;
    run_migrations(&pool, Path::new(REPO_MIGRATIONS))
        .await
        .unwrap();
    sqlx::query("UPDATE export_switch SET owner = 'rust'")
        .execute(&pool)
        .await
        .unwrap();
    seed(&pool).await
}

async fn insert_job(env: &Env, actor: Uuid, request: Value) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO export_jobs (actor_id, idempotency_key, payload_hash, format, request, authz_version)
         SELECT $1, $2, 'test', $3, $4, authz_version FROM app_users WHERE id = $1 RETURNING id",
    )
    .bind(actor)
    .bind(Uuid::new_v4().to_string())
    .bind(request["format"].as_str().unwrap())
    .bind(&request)
    .fetch_one(&env.pool)
    .await
    .unwrap()
}

fn selected(format: &str, ids: &[Uuid]) -> Value {
    json!({ "requestId": Uuid::new_v4(), "format": format, "selectedIds": ids })
}

fn by_query(format: &str, filters: Value) -> Value {
    json!({
        "requestId": Uuid::new_v4(),
        "format": format,
        "query": { "filters": filters, "offset": 0, "limit": 50, "sort": [] }
    })
}

async fn admin_job(env: &Env) -> Uuid {
    insert_job(env, env.admin, selected("xlsx", &env.employees_a)).await
}

#[derive(Debug, sqlx::FromRow)]
struct JobRow {
    status: String,
    attempts: i32,
    error_code: Option<String>,
    artifact_id: Option<Uuid>,
    artifact_reserved_id: Option<Uuid>,
    artifact_object_key: Option<String>,
    lease_token: Option<Uuid>,
    owner: String,
}

async fn job(env: &Env, id: Uuid) -> JobRow {
    sqlx::query_as(
        "SELECT status, attempts, error_code, artifact_id, artifact_reserved_id, artifact_object_key,
                lease_token, owner
         FROM export_jobs WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&env.pool)
    .await
    .unwrap()
}

async fn expire_lease(env: &Env, id: Uuid) {
    sqlx::query("UPDATE export_jobs SET lease_until = now() - interval '1 second' WHERE id = $1")
        .bind(id)
        .execute(&env.pool)
        .await
        .unwrap();
}

async fn make_due(env: &Env, id: Uuid) {
    sqlx::query("UPDATE export_jobs SET next_run_at = now() - interval '1 second' WHERE id = $1")
        .bind(id)
        .execute(&env.pool)
        .await
        .unwrap();
}

/// 저장소의 객체 파일(표식, 렌더링 임시 디렉터리, 게시 임시 파일 밖).
fn stored_files(root: &Path) -> Vec<PathBuf> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().to_string();
            if name.starts_with('.') {
                continue;
            }
            if path.is_dir() {
                walk(&path, out);
            } else {
                out.push(path);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, &mut out);
    out
}

/// 렌더링 임시 디렉터리가 남지 않았는지.
fn report_dirs(root: &Path) -> usize {
    fs::read_dir(root)
        .unwrap()
        .filter(|entry| {
            entry
                .as_ref()
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".report-")
        })
        .count()
}

#[derive(Debug, sqlx::FromRow)]
struct Artifact {
    id: Uuid,
    object_key: String,
    state: String,
    size: i64,
    sha256: String,
}

async fn artifacts(env: &Env, job_id: Uuid) -> Vec<Artifact> {
    sqlx::query_as(
        "SELECT id, object_key, state, size, sha256 FROM file_objects
         WHERE owner_kind = 'EXPORT' AND owner_id = $1",
    )
    .bind(job_id)
    .fetch_all(&env.pool)
    .await
    .unwrap()
}

/// 성공한 작업: 산출물 1건, 파일 1개, 파일 바이트가 저장된 크기와 해시와 같다.
async fn assert_one_artifact(env: &Env, job_id: Uuid) -> Artifact {
    let row = job(env, job_id).await;
    assert_eq!(row.status, "SUCCEEDED", "{row:?}");
    let mut found = artifacts(env, job_id).await;
    assert_eq!(found.len(), 1);
    let artifact = found.remove(0);
    assert_eq!(artifact.state, "AVAILABLE");
    assert_eq!(row.artifact_id, Some(artifact.id));
    assert_eq!(
        row.artifact_object_key.as_deref(),
        Some(artifact.object_key.as_str())
    );
    let files = stored_files(&env.root);
    assert_eq!(files.len(), 1, "{files:?}");
    let bytes = fs::read(env.root.join(&artifact.object_key)).unwrap();
    assert_eq!(bytes.len() as i64, artifact.size);
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), artifact.sha256);
    artifact
}

async fn audits(env: &Env, outcome: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM audit_events WHERE action = 'export.generate' AND outcome = $1 AND source = 'worker'",
    )
    .bind(outcome)
    .fetch_one(&env.pool)
    .await
    .unwrap()
}

// ---------- 정상 처리와 스냅샷 ----------

#[sqlx::test(migrations = false)]
async fn succeeds_with_projected_snapshot_and_audit(pool: PgPool) {
    let env = setup(pool).await;
    let id = insert_job(&env, env.manager, by_query("xlsx", json!({}))).await;
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(worker.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, id).await;
    let row = job(&env, id).await;
    assert_eq!(row.attempts, 1);
    assert_eq!(row.lease_token, None);
    assert!(artifact.object_key.ends_with(&artifact.id.to_string()));
    // ORG 범위 관리자는 조직 A 3명만, 연락처는 있고 급여는 없다.
    let body: Value =
        serde_json::from_slice(&fs::read(env.root.join(&artifact.object_key)).unwrap()).unwrap();
    let rows = body["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    assert!(rows.iter().all(|row| row["orgId"] == env.org_a.to_string()));
    assert!(rows.iter().all(|row| row.get("email").is_some()));
    assert!(rows.iter().all(|row| row.get("monthlySalary").is_none()));
    assert_eq!(body["email"], true);
    assert_eq!(body["salary"], false);
    assert!(body["snapshotAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!(audits(&env, "SUCCESS").await, 1);
    let subjects: Value = sqlx::query_scalar("SELECT subject_ids FROM export_jobs WHERE id = $1")
        .bind(id)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(subjects.as_array().unwrap().len(), 3);
    assert!(!worker.claim_and_run().await.unwrap());
    assert_eq!(renderer.calls(), 1);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn name_filter_and_row_limit(pool: PgPool) {
    let env = setup(pool).await;
    let filtered = insert_job(
        &env,
        env.admin,
        by_query("xlsx", json!({ "name": "사원02" })),
    )
    .await;
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(worker.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, filtered).await;
    let body: Value =
        serde_json::from_slice(&fs::read(env.root.join(&artifact.object_key)).unwrap()).unwrap();
    assert_eq!(body["rows"].as_array().unwrap().len(), 1);
    assert_eq!(body["rows"][0]["name"], "가상사원02");
    assert_eq!(body["salary"], true);

    // PDF 한도 100건을 넘으면 재시도 없이 종료 FAILED다.
    sqlx::query(
        "INSERT INTO employees (employee_no, name, org_id, hire_date)
         SELECT 'L' || g, '대량' || g, $1, '2020-01-01' FROM generate_series(1, 101) g",
    )
    .bind(env.org_b)
    .execute(&env.pool)
    .await
    .unwrap();
    let big = insert_job(&env, env.admin, by_query("pdf", json!({}))).await;
    assert!(worker.claim_and_run().await.unwrap());
    let row = job(&env, big).await;
    assert_eq!((row.status.as_str(), row.attempts), ("FAILED", 4));
    assert_eq!(row.error_code.as_deref(), Some("GENERATION_FAILED"));
    assert_eq!(renderer.calls(), 1);
    assert!(!worker.claim_and_run().await.unwrap());
    env.finish().await;
}

// ---------- 동시성, 임대, 세션 잠금 ----------

#[sqlx::test(migrations = false)]
async fn two_workers_only_one_runs(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let gate = Arc::new(Gate::default());
    let first = Fake::new(vec![Act::Wait(Arc::clone(&gate))]);
    let second = Fake::new(vec![]);
    let mut a = env.exporter(Arc::clone(&first), config());
    let mut b = env.exporter(Arc::clone(&second), config());
    let running = tokio::spawn(async move { a.claim_and_run().await.unwrap() });
    gate.wait_reached().await;
    assert!(!b.claim_and_run().await.unwrap());
    gate.release();
    assert!(running.await.unwrap());
    assert!(!b.claim_and_run().await.unwrap());
    assert_eq!((first.calls(), second.calls()), (1, 0));
    assert_eq!(job(&env, id).await.attempts, 1);
    assert_one_artifact(&env, id).await;
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn session_lock_excludes_node_processor(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let key = sha256_key(&format!("export:{id}"));
    // TS processExportJob이 잠금을 잡고 있는 동안에는 선점하지 않고 행도 바꾸지 않는다.
    let mut node = env.pool.acquire().await.unwrap().detach();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(key)
        .execute(&mut node)
        .await
        .unwrap();
    let gate = Arc::new(Gate::default());
    let renderer = Fake::new(vec![Act::Wait(Arc::clone(&gate))]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(!worker.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!((row.status.as_str(), row.attempts), ("PENDING", 0));
    assert_eq!((row.lease_token, row.artifact_reserved_id), (None, None));
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(key)
        .execute(&mut node)
        .await
        .unwrap();
    // Rust가 처리하는 동안에는 Node 처리기가 같은 잠금을 잡지 못한다.
    let running = tokio::spawn(async move { worker.claim_and_run().await.unwrap() });
    gate.wait_reached().await;
    let held: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
        .bind(key)
        .fetch_one(&mut node)
        .await
        .unwrap();
    assert!(!held);
    gate.release();
    assert!(running.await.unwrap());
    let free: bool = sqlx::query_scalar("SELECT pg_try_advisory_lock($1)")
        .bind(key)
        .fetch_one(&mut node)
        .await
        .unwrap();
    assert!(free, "작업이 끝나면 잠금이 풀린다");
    node.close().await.unwrap();
    assert_one_artifact(&env, id).await;
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn crash_during_render_then_lease_takeover(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(Arc::clone(&renderer), with_hook(crash_at(Point::Rendered)));
    assert!(crashed.claim_and_run().await.unwrap());
    let first = job(&env, id).await;
    assert_eq!((first.status.as_str(), first.attempts), ("RUNNING", 1));
    let reserved = first.artifact_reserved_id.unwrap();
    // 임대가 살아 있는 동안에는 아무도 잡지 않는다.
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(!next.claim_and_run().await.unwrap());
    expire_lease(&env, id).await;
    assert!(next.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, id).await;
    assert_eq!(artifact.id, reserved);
    assert_eq!(job(&env, id).await.attempts, 2);
    assert_eq!(renderer.calls(), 2);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn crash_before_publish_reuses_reserved_id(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(
        Arc::clone(&renderer),
        with_hook(crash_at(Point::PublishLocked)),
    );
    assert!(crashed.claim_and_run().await.unwrap());
    let first = job(&env, id).await;
    assert!(artifacts(&env, id).await.is_empty());
    assert!(stored_files(&env.root).is_empty());
    expire_lease(&env, id).await;
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(next.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, id).await;
    assert_eq!(Some(artifact.id), first.artifact_reserved_id);
    assert_eq!(Some(artifact.object_key), first.artifact_object_key);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn crash_after_publish_completes_without_rendering(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(Arc::clone(&renderer), with_hook(crash_at(Point::Published)));
    assert!(crashed.claim_and_run().await.unwrap());
    let published = artifacts(&env, id).await;
    assert_eq!(published.len(), 1);
    assert_eq!(published[0].state, "PENDING");
    expire_lease(&env, id).await;
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(next.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, id).await;
    assert_eq!(artifact.sha256, published[0].sha256);
    assert_eq!(
        renderer.calls(),
        1,
        "저장된 해시로 검증하고 다시 렌더링하지 않는다"
    );
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn existing_file_hash_mismatch_fails_terminally(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(Arc::clone(&renderer), with_hook(crash_at(Point::Published)));
    assert!(crashed.claim_and_run().await.unwrap());
    let published = artifacts(&env, id).await.remove(0);
    fs::write(env.root.join(&published.object_key), b"tampered").unwrap();
    expire_lease(&env, id).await;
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(next.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!((row.status.as_str(), row.attempts), ("FAILED", 4));
    assert!(!next.claim_and_run().await.unwrap());
    assert_eq!(renderer.calls(), 1);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn orphan_after_link_before_commit_is_removed(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(Arc::clone(&renderer), with_hook(crash_at(Point::Linked)));
    assert!(crashed.claim_and_run().await.unwrap());
    // link는 됐지만 메타데이터는 롤백됐다.
    assert_eq!(stored_files(&env.root).len(), 1);
    assert!(artifacts(&env, id).await.is_empty());
    assert_eq!(job(&env, id).await.artifact_id, None);
    expire_lease(&env, id).await;
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(next.claim_and_run().await.unwrap());
    assert_one_artifact(&env, id).await;
    assert_eq!(renderer.calls(), 2);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn month_boundary_keeps_fixed_object_key(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let january = Config {
        clock: || time::macros::datetime!(2027-01-31 23:59:59 UTC),
        ..with_hook(crash_at(Point::Linked))
    };
    let mut crashed = env.exporter(Arc::clone(&renderer), january);
    assert!(crashed.claim_and_run().await.unwrap());
    let key = job(&env, id).await.artifact_object_key.unwrap();
    assert!(key.starts_with("2027/01/"), "{key}");
    assert!(env.root.join(&key).is_file());
    expire_lease(&env, id).await;
    let february = Config {
        clock: || time::macros::datetime!(2027-02-01 00:00:01 UTC),
        ..config()
    };
    let mut next = env.exporter(Arc::clone(&renderer), february);
    assert!(next.claim_and_run().await.unwrap());
    let artifact = assert_one_artifact(&env, id).await;
    assert_eq!(artifact.object_key, key);
    assert!(!env.root.join("2027/02").exists());
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn expired_old_worker_cannot_publish_or_complete(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let gate = Arc::new(Gate::default());
    let old_renderer = Fake::new(vec![Act::Wait(Arc::clone(&gate))]);
    let unlocked = Config {
        session_lock: false,
        ..config()
    };
    let mut old = env.exporter(Arc::clone(&old_renderer), unlocked.clone());
    let running = tokio::spawn(async move { old.claim_and_run().await.unwrap() });
    gate.wait_reached().await;
    expire_lease(&env, id).await;
    let mut fresh = env.exporter(Fake::new(vec![]), unlocked);
    assert!(fresh.claim_and_run().await.unwrap());
    let done = assert_one_artifact(&env, id).await;
    gate.release();
    assert!(running.await.unwrap());
    // 이전 Worker의 메타데이터, 파일, 완료 기록은 반영되지 않는다.
    let after = assert_one_artifact(&env, id).await;
    assert_eq!(
        (after.id, after.sha256, after.size),
        (done.id, done.sha256, done.size)
    );
    assert_eq!(
        report_dirs(&env.root),
        0,
        "이전 Worker의 임시 파일도 지운다"
    );
    assert_eq!(job(&env, id).await.attempts, 2);
    assert_eq!(audits(&env, "SUCCESS").await, 1);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn resumed_old_worker_keeps_published_file(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let gate = Arc::new(Gate::default());
    let unlocked = Config {
        session_lock: false,
        ..config()
    };
    // 이전 Worker는 스냅샷 뒤, 기존 파일 확인 전에 멈춘다.
    let mut old = env.exporter(
        Fake::new(vec![]),
        Config {
            hook: Some(pause_at(Point::Snapshotted, Arc::clone(&gate))),
            ..unlocked.clone()
        },
    );
    let running = tokio::spawn(async move { old.claim_and_run().await.unwrap() });
    gate.wait_reached().await;
    expire_lease(&env, id).await;
    let mut fresh = env.exporter(Fake::new(vec![]), unlocked);
    assert!(fresh.claim_and_run().await.unwrap());
    let done = assert_one_artifact(&env, id).await;
    gate.release();
    assert!(running.await.unwrap());
    // 임대 확인이 실패하므로 정상 파일을 고아로 지우지 않는다.
    let after = assert_one_artifact(&env, id).await;
    assert_eq!(after.sha256, done.sha256);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn lease_expiry_inside_publish_does_not_allow_takeover(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let gate = Arc::new(Gate::default());
    let short = Config {
        session_lock: false,
        lease: Duration::from_secs(1),
        hook: Some(pause_at(Point::PublishLocked, Arc::clone(&gate))),
        ..config()
    };
    let renderer = Fake::new(vec![]);
    let mut slow = env.exporter(Arc::clone(&renderer), short);
    let running = tokio::spawn(async move { slow.claim_and_run().await.unwrap() });
    gate.wait_reached().await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let expired: bool =
        sqlx::query_scalar("SELECT lease_until < now() FROM export_jobs WHERE id = $1")
            .bind(id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert!(expired);
    let mut other = env.exporter(
        Arc::clone(&renderer),
        Config {
            session_lock: false,
            ..config()
        },
    );
    assert!(
        !other.claim_and_run().await.unwrap(),
        "게시 중인 행은 SKIP LOCKED로 건너뛴다"
    );
    gate.release();
    assert!(running.await.unwrap());
    assert_one_artifact(&env, id).await;
    assert_eq!(job(&env, id).await.attempts, 1);
    assert_eq!(renderer.calls(), 1);
    env.finish().await;
}

// ---------- 재시도와 과부하 방지 ----------

#[sqlx::test(migrations = false)]
async fn non_retryable_error_ends_after_one_attempt(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![Act::Invalid]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(worker.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!((row.status.as_str(), row.attempts), ("FAILED", 4));
    assert_eq!(row.error_code.as_deref(), Some("GENERATION_FAILED"));
    assert_eq!(worker.consecutive_failures(), 0);
    assert!(!worker.claim_and_run().await.unwrap());
    assert_eq!(renderer.calls(), 1);
    assert_eq!(report_dirs(&env.root), 0);
    env.finish().await;
}

#[test]
fn retry_delay_ranges() {
    for (attempt, low, high) in [(1, 5.0, 10.0), (2, 10.0, 20.0), (3, 20.0, 40.0)] {
        for random in [0.0, 0.25, 0.5, 0.999] {
            let delay = retry_delay(attempt, random).as_secs_f64();
            assert!((low..high).contains(&delay), "{attempt} {random} {delay}");
        }
    }
}

#[sqlx::test(migrations = false)]
async fn four_retryable_failures_end_failed_with_backoff(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![Act::Transient; 4]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    for (attempt, low, high) in [(1, 5.0, 10.0), (2, 10.0, 20.0), (3, 20.0, 40.0)] {
        assert!(worker.claim_and_run().await.unwrap());
        let (status, attempts, delay): (String, i32, f64) = sqlx::query_as(
            "SELECT status, attempts, extract(epoch FROM next_run_at - updated_at)::float8
             FROM export_jobs WHERE id = $1",
        )
        .bind(id)
        .fetch_one(&env.pool)
        .await
        .unwrap();
        assert_eq!((status.as_str(), attempts), ("FAILED", attempt));
        assert!((low..high).contains(&delay), "attempt {attempt}: {delay}");
        // 지연이 지나기 전에는 잡지 않는다.
        assert!(!worker.claim_and_run().await.unwrap());
        make_due(&env, id).await;
    }
    assert!(worker.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!((row.status.as_str(), row.attempts), ("FAILED", 4));
    let next: Option<OffsetDateTime> =
        sqlx::query_scalar("SELECT next_run_at FROM export_jobs WHERE id = $1")
            .bind(id)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(next, None);
    assert!(!worker.claim_and_run().await.unwrap());
    assert_eq!(renderer.calls(), 4);
    assert_eq!(worker.consecutive_failures(), 4);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn fourth_attempt_lease_expiry_fails_without_fifth_run(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    sqlx::query("UPDATE export_jobs SET status = 'FAILED', attempts = 3 WHERE id = $1")
        .bind(id)
        .execute(&env.pool)
        .await
        .unwrap();
    let renderer = Fake::new(vec![]);
    let mut crashed = env.exporter(Arc::clone(&renderer), with_hook(crash_at(Point::Rendered)));
    assert!(crashed.claim_and_run().await.unwrap());
    assert_eq!(job(&env, id).await.attempts, 4);
    expire_lease(&env, id).await;
    let mut next = env.exporter(Arc::clone(&renderer), config());
    assert!(!next.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!((row.status.as_str(), row.attempts), ("FAILED", 4));
    assert_eq!(row.error_code.as_deref(), Some("GENERATION_FAILED"));
    assert_eq!(row.lease_token, None);
    assert_eq!(renderer.calls(), 1);
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn five_consecutive_retryable_failures_pause_claims(pool: PgPool) {
    let env = setup(pool).await;
    let mut ids = Vec::new();
    for _ in 0..6 {
        ids.push(admin_job(&env).await);
    }
    let renderer = Fake::new(vec![Act::Transient; 5]);
    let mut worker = env.exporter(
        Arc::clone(&renderer),
        Config {
            pause_after: 5,
            ..config()
        },
    );
    for _ in 0..5 {
        assert!(worker.claim_and_run().await.unwrap());
    }
    assert_eq!(worker.consecutive_failures(), 5);
    assert!(worker.paused());
    // 중지 동안에는 대기 중인 6번째 작업도 잡지 않고, 실패한 행의 시도 수와 임대도 그대로다.
    assert!(!worker.claim_and_run().await.unwrap());
    let waiting = job(&env, ids[5]).await;
    assert_eq!((waiting.status.as_str(), waiting.attempts), ("PENDING", 0));
    for id in &ids[..5] {
        let row = job(&env, *id).await;
        assert_eq!(
            (row.status.as_str(), row.attempts, row.lease_token),
            ("FAILED", 1, None)
        );
    }
    worker.end_pause();
    assert!(worker.claim_and_run().await.unwrap());
    assert_eq!(job(&env, ids[5]).await.status, "SUCCEEDED");
    assert_eq!(worker.consecutive_failures(), 0);
    assert_eq!(renderer.calls(), 6);
    env.finish().await;
}

// ---------- 권한 ----------

#[sqlx::test(migrations = false)]
async fn permission_revoked_before_completion_is_denied(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let revoke_pool = env.pool.clone();
    let admin = env.admin;
    let hook: Hook = Arc::new(move |point| {
        let pool = revoke_pool.clone();
        Box::pin(async move {
            if point == Point::Published {
                sqlx::query("UPDATE app_users SET authz_version = authz_version + 1 WHERE id = $1")
                    .bind(admin)
                    .execute(&pool)
                    .await
                    .unwrap();
            }
            Step::Continue
        })
    });
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), with_hook(hook));
    assert!(worker.claim_and_run().await.unwrap());
    let row = job(&env, id).await;
    assert_eq!(row.status, "DENIED");
    assert_eq!(row.error_code.as_deref(), Some("FORBIDDEN"));
    assert_eq!(row.lease_token, None);
    assert_eq!(artifacts(&env, id).await[0].state, "PENDING");
    assert_eq!(
        (audits(&env, "DENIED").await, audits(&env, "SUCCESS").await),
        (1, 0)
    );
    assert!(!worker.claim_and_run().await.unwrap());
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn out_of_scope_selection_and_inactive_actor_are_denied(pool: PgPool) {
    let env = setup(pool).await;
    let mut ids = env.employees_a.clone();
    ids.push(env.employee_b);
    let foreign = insert_job(&env, env.manager, selected("xlsx", &ids)).await;
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(worker.claim_and_run().await.unwrap());
    assert_eq!(job(&env, foreign).await.status, "DENIED");
    let items: i64 = sqlx::query_scalar("SELECT count(*) FROM export_job_items WHERE job_id = $1")
        .bind(foreign)
        .fetch_one(&env.pool)
        .await
        .unwrap();
    assert_eq!(items, 0, "거부된 스냅샷은 롤백된다");

    let inactive = admin_job(&env).await;
    sqlx::query("UPDATE app_users SET active = 0 WHERE id = $1")
        .bind(env.admin)
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(worker.claim_and_run().await.unwrap());
    assert_eq!(job(&env, inactive).await.status, "DENIED");
    assert_eq!(audits(&env, "DENIED").await, 2);
    assert_eq!(renderer.calls(), 0);
    env.finish().await;
}

// ---------- 소유자와 기존 행 ----------

#[sqlx::test(migrations = false)]
async fn terminal_and_node_owned_rows_never_run(pool: PgPool) {
    let env = setup(pool).await;
    for status in ["SUCCEEDED", "DENIED", "FAILED"] {
        let id = admin_job(&env).await;
        sqlx::query("UPDATE export_jobs SET status = $2, attempts = 4 WHERE id = $1")
            .bind(id)
            .bind(status)
            .execute(&env.pool)
            .await
            .unwrap();
    }
    // 시도 수와 관계없이 SUCCEEDED, DENIED는 잡지 않는다.
    for status in ["SUCCEEDED", "DENIED"] {
        let id = admin_job(&env).await;
        sqlx::query("UPDATE export_jobs SET status = $2 WHERE id = $1")
            .bind(id)
            .bind(status)
            .execute(&env.pool)
            .await
            .unwrap();
    }
    sqlx::query("UPDATE export_switch SET owner = 'node'")
        .execute(&env.pool)
        .await
        .unwrap();
    let node = admin_job(&env).await;
    assert_eq!(job(&env, node).await.owner, "node");
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(!worker.claim_and_run().await.unwrap());
    assert_eq!(renderer.calls(), 0);
    let row = job(&env, node).await;
    assert_eq!((row.status.as_str(), row.attempts), ("PENDING", 0));
    env.finish().await;
}

#[sqlx::test(migrations = false)]
async fn ts_left_artifact_and_pending_file_are_reused(pool: PgPool) {
    let env = setup(pool).await;
    let id = admin_job(&env).await;
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    assert!(worker.claim_and_run().await.unwrap());
    let first = assert_one_artifact(&env, id).await;
    // TS가 남긴 상태(tests/integration/exports.test.ts:73과 같은 조건): artifact_id와 PENDING 파일, 임대 열 없음.
    sqlx::query(
        "UPDATE export_jobs SET status = 'FAILED', attempts = 1, artifact_reserved_id = NULL,
                artifact_object_key = NULL WHERE id = $1",
    )
    .bind(id)
    .execute(&env.pool)
    .await
    .unwrap();
    sqlx::query("UPDATE file_objects SET state = 'PENDING' WHERE id = $1")
        .bind(first.id)
        .execute(&env.pool)
        .await
        .unwrap();
    assert!(worker.claim_and_run().await.unwrap());
    let again = assert_one_artifact(&env, id).await;
    assert_eq!((again.id, again.object_key), (first.id, first.object_key));
    assert_eq!(renderer.calls(), 1);
    let row = job(&env, id).await;
    assert_eq!(row.artifact_reserved_id, None);
    env.finish().await;
}

// ---------- 마이그레이션 ----------

/// 저널의 처음 38개 항목(0038 전)만 담은 임시 마이그레이션 디렉터리.
struct Before38(PathBuf);

impl Before38 {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("ax-worker-migrate-{}", Uuid::new_v4()));
        fs::create_dir_all(root.join("meta")).unwrap();
        let text =
            fs::read_to_string(Path::new(REPO_MIGRATIONS).join("meta/_journal.json")).unwrap();
        let mut journal: Value = serde_json::from_str(&text).unwrap();
        let entries = journal["entries"].as_array_mut().unwrap();
        entries.truncate(38);
        for entry in entries.iter() {
            let file = format!("{}.sql", entry["tag"].as_str().unwrap());
            fs::copy(Path::new(REPO_MIGRATIONS).join(&file), root.join(&file)).unwrap();
        }
        fs::write(root.join("meta/_journal.json"), journal.to_string()).unwrap();
        Self(root)
    }
}

impl Drop for Before38 {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[sqlx::test(migrations = false)]
async fn migration_applies_on_empty_db_without_pgboss(pool: PgPool) {
    let pool = own_pool(&pool).await;
    let applied = run_migrations(&pool, Path::new(REPO_MIGRATIONS))
        .await
        .unwrap();
    assert!(applied >= 39);
    let pgboss: bool = sqlx::query_scalar("SELECT to_regclass('pgboss.job') IS NULL")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(pgboss);
    let owner: String = sqlx::query_scalar("SELECT owner FROM export_switch")
        .fetch_one(&pool)
        .await
        .unwrap();
    // 0039가 빈 DB의 출력 소유자를 rust로 바꾼다(Task 10.3).
    assert_eq!(owner, "rust");
    assert_eq!(
        run_migrations(&pool, Path::new(REPO_MIGRATIONS))
            .await
            .unwrap(),
        0
    );
    pool.close().await;
}

#[sqlx::test(migrations = false)]
async fn migration_on_existing_db_with_pgboss_fixes_terminal_rows(pool: PgPool) {
    let pool = own_pool(&pool).await;
    let before = Before38::new();
    assert_eq!(run_migrations(&pool, &before.0).await.unwrap(), 38);
    // boss-init이 만든 pgboss 스키마를 흉내 낸다(이 SQL이 읽는 열만).
    sqlx::raw_sql(
        "CREATE SCHEMA pgboss;
         CREATE TYPE pgboss.job_state AS ENUM ('created','retry','active','completed','cancelled','failed');
         CREATE TABLE pgboss.job (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL,
                                  state pgboss.job_state NOT NULL, data jsonb)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let env = seed(&pool).await;
    let request = selected("xlsx", &env.employees_a);
    let mut rows = Vec::new();
    for (status, queue) in [
        ("SUCCEEDED", Some("active")),
        ("DENIED", None),
        ("FAILED", None),
        ("FAILED", Some("retry")),
        ("FAILED", Some("completed")),
        ("PENDING", None),
    ] {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO export_jobs (actor_id, idempotency_key, payload_hash, format, request, status, authz_version)
             VALUES ($1, $2, 'test', 'xlsx', $3, $4, 1) RETURNING id",
        )
        .bind(env.admin)
        .bind(Uuid::new_v4().to_string())
        .bind(&request)
        .bind(status)
        .fetch_one(&pool)
        .await
        .unwrap();
        if let Some(state) = queue {
            sqlx::query(
                "INSERT INTO pgboss.job (name, state, data)
                 VALUES ('employee-export', $1::pgboss.job_state, jsonb_build_object('exportJobId', $2::text))",
            )
            .bind(state)
            .bind(id.to_string())
            .execute(&pool)
            .await
            .unwrap();
        }
        rows.push(id);
    }
    // 0038부터 0040까지. 0039는 export_switch만 바꾸고 기존 행의 owner는 그대로 둔다.
    assert_eq!(
        run_migrations(&pool, Path::new(REPO_MIGRATIONS))
            .await
            .unwrap(),
        3
    );
    let mut attempts = Vec::new();
    for id in &rows {
        let row = job(&env, *id).await;
        assert_eq!(row.owner, "node");
        attempts.push(row.attempts);
    }
    assert_eq!(attempts, [4, 4, 4, 0, 4, 0]);
    assert_eq!(
        run_migrations(&pool, Path::new(REPO_MIGRATIONS))
            .await
            .unwrap(),
        0
    );

    // 인수 뒤(owner = rust) 살아 있는 재시도가 있던 FAILED와 PENDING만 실행된다.
    sqlx::query("UPDATE export_jobs SET owner = 'rust'")
        .execute(&pool)
        .await
        .unwrap();
    let renderer = Fake::new(vec![]);
    let mut worker = env.exporter(Arc::clone(&renderer), config());
    while worker.claim_and_run().await.unwrap() {}
    let statuses: Vec<String> = {
        let mut out = Vec::new();
        for id in &rows {
            out.push(job(&env, *id).await.status);
        }
        out
    };
    assert_eq!(
        statuses,
        [
            "SUCCEEDED",
            "DENIED",
            "FAILED",
            "SUCCEEDED",
            "FAILED",
            "SUCCEEDED"
        ]
    );
    assert_eq!(renderer.calls(), 2);
    assert!(artifacts(&env, rows[0]).await.is_empty());
    env.finish().await;
}

#[test]
fn snapshot_salary_sql_matches_org() {
    let sql = include_str!("../src/sql/snapshot_batch.sql");
    let expected = ax_org::employees::current_salary_sql().replace("$tz", "$9");
    assert!(sql.contains(&expected));
}

// ---------- 주기 작업 ----------

#[sqlx::test(migrations = false)]
async fn periodic_tick_runs_only_as_leader_and_deletes_files(pool: PgPool) {
    let env = setup(pool).await;
    let storage = FsStorage::new(env.root.clone());
    let key = format!("2026/12/{}", Uuid::new_v4());
    let stored = storage.put(&key, &b"remove me"[..], 9).await.unwrap();
    sqlx::query(
        "INSERT INTO file_objects (owner_kind, owner_id, original_name, size, content_type, sha256,
             backend_id, object_key, state, scan_status)
         VALUES ('EXPORT', $1, 'a.xlsx', 9, 'application/pdf', $2, 'fs', $3, 'DELETE_PENDING', 'WAIVED')",
    )
    .bind(Uuid::new_v4())
    .bind(&stored.sha256)
    .bind(&key)
    .execute(&env.pool)
    .await
    .unwrap();
    let mut state = Periodic::default();
    let mut other = env.pool.acquire().await.unwrap().detach();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(sha256_key(LEADER_KEY))
        .execute(&mut other)
        .await
        .unwrap();
    assert!(
        !periodic::tick(&env.pool, &storage, &mut state)
            .await
            .unwrap()
    );
    assert!(env.root.join(&key).is_file());
    other.close().await.unwrap();
    assert!(
        periodic::tick(&env.pool, &storage, &mut state)
            .await
            .unwrap()
    );
    assert!(!env.root.join(&key).exists());
    let file_state: String =
        sqlx::query_scalar("SELECT state FROM file_objects WHERE object_key = $1")
            .bind(&key)
            .fetch_one(&env.pool)
            .await
            .unwrap();
    assert_eq!(file_state, "DELETED");
    env.finish().await;
}

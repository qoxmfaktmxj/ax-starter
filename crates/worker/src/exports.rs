//! 출력 작업 선점, 임대, 산출물 게시(Task 9.1 Produces `exports::claim_and_run`).
//!
//! TS `packages/server/exports/processor.ts` `processExportJob`과 같은 업무 결과를 내고, pg-boss 대신
//! `export_jobs`의 임대 열(`attempts`, `next_run_at`, `lease_until`, `lease_token`, `artifact_reserved_id`,
//! `artifact_object_key`)로 재시도와 인수를 한다. Worker는 한 번에 1건만 처리한다.
//!
//! 처리 중에는 TS와 같은 세션 advisory lock(`sha256("export:<id>")` 앞 8바이트)을 잡는다. 같은 DB에서 Node
//! 처리기를 직접 부르는 통합 시험과 동시에 돌아도 한 작업을 두 처리기가 함께 실행하지 않는다. 잠금은
//! 풀에서 떼어 낸 전용 연결에 잡고 작업이 끝나면 연결을 닫아 푼다(작업이 중간에 버려져도 연결이 닫히며 풀린다).

use std::{
    future::Future,
    io::ErrorKind,
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::anyhow;
use ax_auth::policy::{Field, can, can_read_field, permissions_for_role, project_employee};
use ax_groupware::storage::FsStorage;
use ax_kernel::{
    actor::{Actor, DataScope, Permission},
    db::{Tx, begin},
    lock::sha256_key,
    rules::like_contains,
    time::BUSINESS_TIME_ZONE,
};
use ax_org::employees::{ScopeFilter, scope_filter};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Connection, PgConnection, PgPool};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};
use tokio::{io::AsyncReadExt, sync::Mutex};
use uuid::Uuid;

use crate::render::{self, Columns, RenderError};

/// 시도 최대 횟수(pg-boss `retryLimit 3` + 최초 1회, `scripts/migrate.ts:14-17`).
pub const MAX_ATTEMPTS: i32 = 4;
const XLSX: &str = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PDF: &str = "application/pdf";

/// 출력 형식.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Xlsx,
    Pdf,
}

impl Format {
    fn parse(raw: &str) -> Option<Self> {
        match raw {
            "xlsx" => Some(Self::Xlsx),
            "pdf" => Some(Self::Pdf),
            _ => None,
        }
    }

    fn extension(self) -> &'static str {
        match self {
            Self::Xlsx => "xlsx",
            Self::Pdf => "pdf",
        }
    }

    fn content_type(self) -> &'static str {
        match self {
            Self::Xlsx => XLSX,
            Self::Pdf => PDF,
        }
    }

    /// processor.ts:64 출력 건수 한도.
    fn max_rows(self) -> usize {
        match self {
            Self::Xlsx => 2000,
            Self::Pdf => 100,
        }
    }
}

/// 렌더러에 넘기는 한 작업의 입력. 결과는 `path`에 쓴다.
pub struct RenderJob<'a> {
    pub format: Format,
    pub rows: &'a [Value],
    pub path: &'a Path,
    pub snapshot_at: &'a str,
    pub columns: Columns,
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// 출력물 렌더러. 운영은 [`ReportRenderer`](`render::xlsx`, `render::pdf`)이고 시험은 Chromium 없이 대신한다.
pub trait Renderer: Send + Sync {
    fn render<'a>(&'a self, job: RenderJob<'a>) -> BoxFuture<'a, Result<(), RenderError>>;
}

/// 운영 렌더러. XLSX는 블로킹 작업 스레드에서, PDF는 Chromium 인쇄 결과를 파일로 쓴다.
pub struct ReportRenderer;

impl Renderer for ReportRenderer {
    fn render<'a>(&'a self, job: RenderJob<'a>) -> BoxFuture<'a, Result<(), RenderError>> {
        Box::pin(async move {
            match job.format {
                Format::Xlsx => {
                    let rows = job.rows.to_vec();
                    let path = job.path.to_path_buf();
                    let snapshot_at = job.snapshot_at.to_owned();
                    let columns = job.columns;
                    tokio::task::spawn_blocking(move || {
                        render::xlsx::render_to_file(&rows, &path, &snapshot_at, columns)
                    })
                    .await
                    .map_err(|error| RenderError::Transient(error.into()))?
                }
                Format::Pdf => {
                    let bytes = render::pdf::render(job.rows, job.snapshot_at).await?;
                    tokio::fs::write(job.path, bytes)
                        .await
                        .map_err(|error| RenderError::Transient(error.into()))
                }
            }
        })
    }
}

/// 시험 훅 지점. 운영에서는 쓰지 않는다.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Point {
    /// 스냅샷을 만든 뒤 기존 파일 확인 전.
    Snapshotted,
    /// 렌더링을 마치고 게시 트랜잭션 전.
    Rendered,
    /// 게시 트랜잭션에서 작업 행을 잠근 직후.
    PublishLocked,
    /// `link` 뒤 커밋 전.
    Linked,
    /// 게시 커밋 뒤 완료 트랜잭션 전.
    Published,
}

/// 시험 훅의 결정. `Crash`는 그 지점에서 프로세스가 죽은 것처럼 아무것도 기록하지 않고 멈춘다.
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Continue,
    Crash,
}

#[doc(hidden)]
pub type Hook = Arc<dyn Fn(Point) -> BoxFuture<'static, Step> + Send + Sync>;

/// Worker 설정. 기본값이 운영 값이다(spec D12).
#[derive(Clone)]
pub struct Config {
    /// 임대 길이(5분).
    pub lease: Duration,
    /// 임대 연장 주기(60초).
    pub renew_every: Duration,
    /// 작업당 렌더링 한도(120초).
    pub render_timeout: Duration,
    /// 연속 재시도 대상 실패가 이 수에 이르면 선점을 멈춘다(5건).
    pub pause_after: u32,
    /// 선점을 멈추는 시간(60초).
    pub pause_for: Duration,
    /// TS와 같은 세션 advisory lock을 잡는다. 시험이 임대만으로 막는 경우를 볼 때만 끈다.
    #[doc(hidden)]
    pub session_lock: bool,
    /// 객체 키의 UTC 연월을 정하는 시각. 시험이 월 경계를 흉내 낸다.
    #[doc(hidden)]
    pub clock: fn() -> OffsetDateTime,
    #[doc(hidden)]
    pub hook: Option<Hook>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            lease: Duration::from_secs(300),
            renew_every: Duration::from_secs(60),
            render_timeout: Duration::from_secs(120),
            pause_after: 5,
            pause_for: Duration::from_secs(60),
            session_lock: true,
            clock: OffsetDateTime::now_utc,
            hook: None,
        }
    }
}

/// 출력 Worker 상태. 연속 실패 수와 선점 중지 시각을 가진다.
pub struct Exporter {
    pool: PgPool,
    storage: FsStorage,
    root: PathBuf,
    renderer: Arc<dyn Renderer>,
    config: Config,
    consecutive_failures: u32,
    paused_until: Option<Instant>,
}

/// k번째 시도가 실패한 뒤 다음 시도까지의 지연. pg-boss 12.33과 같은 `5초 * 2^(k-1) * (1 + random)`이다.
/// `random`은 [0, 1) 값이다.
pub fn retry_delay(attempt: i32, random: f64) -> Duration {
    let exponent = attempt.clamp(1, 31) - 1;
    Duration::from_secs_f64(5.0 * f64::from(1_u32 << exponent) * (1.0 + random))
}

/// fs.ts:142 `newObjectKey`와 같은 `YYYY/MM/<id>`(UTC 연월).
fn object_key(now: OffsetDateTime, id: Uuid) -> String {
    format!("{}/{:02}/{id}", now.year(), u8::from(now.month()))
}

/// TS `Date.toISOString()`: UTC, 밀리초 3자리(버림), `Z`.
fn iso_string(at: OffsetDateTime) -> anyhow::Result<String> {
    let at = at.to_offset(time::UtcOffset::UTC);
    let text = at.format(&Rfc3339)?;
    // Rfc3339는 소수부 자릿수가 값마다 다르므로 초까지만 쓰고 밀리초 3자리를 붙인다.
    let seconds = text
        .get(..19)
        .ok_or_else(|| anyhow!("unexpected timestamp format"))?;
    Ok(format!("{seconds}.{:03}Z", at.millisecond()))
}

/// 처리 실패의 분류.
#[derive(Debug)]
enum JobError {
    /// 권한 거부. `DENIED`로 끝낸다(오류 코드는 TS `forbidden`의 `FORBIDDEN`).
    Denied,
    /// 재시도 대상(DB 연결, Chromium 비정상 종료, 렌더링 시간 초과, 저장소 일시 오류).
    Retryable(anyhow::Error),
    /// 재시도하지 않는 오류(데이터 불일치, 산출물 크기/해시 불일치, 예상 밖 산출물 상태).
    Fatal(anyhow::Error),
    /// 임대를 잃었다. 다른 Worker가 맡으므로 아무것도 기록하지 않는다.
    LeaseLost,
    /// 시험 훅이 중단을 흉내 냈다.
    Crashed,
}

impl From<sqlx::Error> for JobError {
    fn from(error: sqlx::Error) -> Self {
        let retryable = match &error {
            sqlx::Error::Database(db) => db.code().is_some_and(|code| {
                // 08 연결, 40 직렬화/교착, 53 자원 부족, 57 운영자 개입(문장 시간 초과 포함).
                ["08", "40", "53", "57"]
                    .iter()
                    .any(|class| code.starts_with(class))
            }),
            sqlx::Error::Io(_)
            | sqlx::Error::Tls(_)
            | sqlx::Error::Protocol(_)
            | sqlx::Error::PoolTimedOut
            | sqlx::Error::PoolClosed
            | sqlx::Error::WorkerCrashed => true,
            _ => false,
        };
        if retryable {
            Self::Retryable(error.into())
        } else {
            Self::Fatal(error.into())
        }
    }
}

/// 저장소 오류. 키 형식 오류만 재시도하지 않는다.
fn storage_error(error: std::io::Error) -> JobError {
    if error.kind() == ErrorKind::InvalidInput {
        JobError::Fatal(error.into())
    } else {
        JobError::Retryable(error.into())
    }
}

fn render_error(error: RenderError) -> JobError {
    match error {
        RenderError::Transient(error) => JobError::Retryable(error),
        RenderError::Timeout => JobError::Retryable(anyhow!("render timeout")),
        RenderError::Invalid(error) => JobError::Fatal(error),
    }
}

/// 선점한 작업.
struct Claim {
    id: Uuid,
    token: Uuid,
    actor_id: Uuid,
    authz_version: i32,
    format: String,
    request: Value,
    attempts: i32,
    artifact_id: Uuid,
    object_key: String,
}

/// `app_users` 한 행.
struct Account {
    id: Uuid,
    employee_id: Option<Uuid>,
    org_id: Option<Uuid>,
    active: i32,
    role_code: String,
    data_scope: String,
    authz_version: i32,
}

/// TS `contextFromRow`: 비활성이거나 범위가 ALL, ORG, SELF가 아니면 403이다.
fn actor_from(account: Option<Account>) -> Result<Actor, JobError> {
    let account = account.ok_or(JobError::Denied)?;
    if account.active == 0 {
        return Err(JobError::Denied);
    }
    let data_scope = match account.data_scope.as_str() {
        "ALL" => DataScope::All,
        "ORG" => DataScope::Org,
        "SELF" => DataScope::SelfOnly,
        _ => return Err(JobError::Denied),
    };
    Ok(Actor {
        actor_id: account.id,
        user_id: String::new(),
        session_id: String::new(),
        permissions: permissions_for_role(&account.role_code),
        role_code: account.role_code,
        data_scope,
        org_id: account.org_id,
        employee_id: account.employee_id,
        authz_version: account.authz_version,
        correlation_id: Uuid::new_v4(),
    })
}

/// TS `scopeSql`의 바인드. 범위가 없으면 403이다.
fn scope_binds(actor: &Actor) -> Result<(Option<Uuid>, Option<Uuid>), JobError> {
    match scope_filter(actor) {
        ScopeFilter::Denied => Err(JobError::Denied),
        filter => filter.binds().map_err(|_| JobError::Denied),
    }
}

/// 요청 JSON의 조회 조건(`ExportRequest`). 빈 문자열은 TS처럼 조건이 아니다.
struct Filters {
    selected: Option<Vec<Uuid>>,
    employee_no: Option<String>,
    name: Option<String>,
    org_id: Option<Uuid>,
    status: Option<String>,
}

fn parse_uuid(value: &Value) -> Result<Uuid, JobError> {
    value
        .as_str()
        .and_then(|text| text.parse().ok())
        .ok_or_else(|| JobError::Fatal(anyhow!("invalid uuid in export request")))
}

fn parse_filters(request: &Value) -> Result<Filters, JobError> {
    let selected = match request.get("selectedIds") {
        Some(Value::Array(ids)) => Some(ids.iter().map(parse_uuid).collect::<Result<_, _>>()?),
        _ => None,
    };
    let filters = request.get("query").and_then(|query| query.get("filters"));
    let text = |key: &str| {
        filters
            .and_then(|filters| filters.get(key))
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    };
    let org_id = match filters.and_then(|filters| filters.get("orgId")) {
        Some(value) if value.as_str().is_some_and(|text| !text.is_empty()) => {
            Some(parse_uuid(value)?)
        }
        _ => None,
    };
    Ok(Filters {
        selected,
        employee_no: text("employeeNo").map(|value| like_contains(&value)),
        name: text("name").map(|value| like_contains(&value)),
        org_id,
        status: text("status"),
    })
}

/// 렌더링 임시 디렉터리. 어떤 경로로 끝나도 지운다(TS `finally`의 unlink, rmdir).
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn fingerprint(mut file: tokio::fs::File) -> std::io::Result<(i64, String)> {
    let mut hash = Sha256::new();
    let mut size: u64 = 0;
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        size += read as u64;
        hash.update(&buffer[..read]);
    }
    let size = i64::try_from(size).map_err(std::io::Error::other)?;
    Ok((size, format!("{:x}", hash.finalize())))
}

/// 세션 advisory lock을 잡은 전용 연결을 닫는다. close는 서버 프로세스가 끝날 때 잠금을 풀어서
/// 바로 뒤의 잠금 시도가 아직 잡힌 것으로 볼 수 있으므로, 먼저 명시적으로 푼다.
async fn close(lock: Option<PgConnection>) {
    if let Some(mut connection) = lock {
        let _ = sqlx::query("SELECT pg_advisory_unlock_all()")
            .execute(&mut connection)
            .await;
        let _ = connection.close().await;
    }
}

impl Exporter {
    /// `root`는 `FILE_ROOT`이다. 렌더링 임시 디렉터리를 같은 파일 시스템(`root/.report-*`)에 만든다.
    pub fn new(pool: PgPool, root: PathBuf, renderer: Arc<dyn Renderer>, config: Config) -> Self {
        Self {
            pool,
            storage: FsStorage::new(root.clone()),
            root,
            renderer,
            config,
            consecutive_failures: 0,
            paused_until: None,
        }
    }

    /// 연속으로 재시도 대상 오류로 실패한 작업 수.
    pub fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// 선점을 멈춘 상태인지.
    pub fn paused(&self) -> bool {
        self.paused_until
            .is_some_and(|until| Instant::now() < until)
    }

    /// 중지 시간이 지난 것처럼 만든다(시험용).
    #[doc(hidden)]
    pub fn end_pause(&mut self) {
        self.paused_until = None;
    }

    /// 실행할 작업 1건을 선점해 끝까지 처리한다. 작업을 잡았으면 `true`, 잡을 것이 없거나 선점을 멈춘
    /// 동안이면 `false`다. 작업 실패는 작업 행에 기록하고 `Ok`이며, 선점이나 실패 기록 자체의 DB 오류만 `Err`이다.
    pub async fn claim_and_run(&mut self) -> anyhow::Result<bool> {
        if self.paused() {
            return Ok(false);
        }
        self.paused_until = None;
        expire_exhausted(&self.pool).await?;
        let Some((claim, lock)) = self.claim().await? else {
            return Ok(false);
        };
        let outcome = self.run(&claim).await;
        let recorded = self.record(&claim, outcome).await;
        close(lock).await;
        recorded?;
        Ok(true)
    }

    /// 선점 조건(Task 9.1): `owner = 'rust'`, `attempts < 4`이고 대기 중(`PENDING`, `FAILED`, 지연 경과)이거나
    /// 임대가 만료된 `RUNNING`. 대기 중 행도 임대가 살아 있으면 잡지 않는다. 세션 잠금을 못 잡은 후보는 건너뛴다.
    async fn claim(&self) -> anyhow::Result<Option<(Claim, Option<PgConnection>)>> {
        let mut lock = if self.config.session_lock {
            Some(self.pool.acquire().await?.detach())
        } else {
            None
        };
        let mut tx = begin(&self.pool).await?;
        let candidates = sqlx::query_scalar!(
            r#"SELECT id FROM export_jobs
               WHERE owner = 'rust' AND attempts < $1
                 AND ((status IN ('PENDING', 'FAILED')
                       AND (next_run_at IS NULL OR next_run_at <= now())
                       AND (lease_until IS NULL OR lease_until < now()))
                   OR (status = 'RUNNING' AND lease_until < now()))
               ORDER BY created_at, id
               LIMIT 5
               FOR UPDATE SKIP LOCKED"#,
            MAX_ATTEMPTS
        )
        .fetch_all(&mut *tx)
        .await?;
        let mut chosen = None;
        for id in candidates {
            let locked = match lock.as_mut() {
                Some(connection) => sqlx::query_scalar!(
                    "SELECT pg_try_advisory_lock($1)",
                    sha256_key(&format!("export:{id}"))
                )
                .fetch_one(&mut *connection)
                .await?
                .unwrap_or(false),
                None => true,
            };
            if locked {
                chosen = Some(id);
                break;
            }
        }
        let Some(id) = chosen else {
            tx.rollback().await?;
            close(lock).await;
            return Ok(None);
        };
        let claim = match self.mark_claimed(&mut tx, id).await {
            Ok(claim) => claim,
            Err(error) => {
                close(lock).await;
                return Err(error);
            }
        };
        if let Err(error) = tx.commit().await {
            close(lock).await;
            return Err(error.into());
        }
        Ok(Some((claim, lock)))
    }

    /// 시도 수와 임대를 기록하고 산출물 ID와 객체 키를 처음 선점할 때 고정한다.
    async fn mark_claimed(&self, tx: &mut Tx, id: Uuid) -> anyhow::Result<Claim> {
        let current = sqlx::query!(
            "SELECT artifact_id, artifact_reserved_id, artifact_object_key FROM export_jobs WHERE id = $1",
            id
        )
        .fetch_one(&mut **tx)
        .await?;
        let artifact_id = current
            .artifact_id
            .or(current.artifact_reserved_id)
            .unwrap_or_else(Uuid::new_v4);
        let object_key = match current.artifact_object_key {
            Some(key) => key,
            None => sqlx::query_scalar!(
                "SELECT object_key FROM file_objects WHERE id = $1",
                artifact_id
            )
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or_else(|| object_key((self.config.clock)(), artifact_id)),
        };
        let token = Uuid::new_v4();
        let row = sqlx::query!(
            r#"UPDATE export_jobs SET
                 attempts = attempts + 1,
                 status = 'RUNNING',
                 lease_until = now() + make_interval(secs => $2),
                 lease_token = $3,
                 artifact_reserved_id = CASE WHEN artifact_id IS NULL THEN $4 ELSE artifact_reserved_id END,
                 artifact_object_key = $5,
                 updated_at = now()
               WHERE id = $1
               RETURNING actor_id, authz_version, format, request, attempts"#,
            id,
            self.config.lease.as_secs_f64(),
            token,
            artifact_id,
            object_key
        )
        .fetch_one(&mut **tx)
        .await?;
        Ok(Claim {
            id,
            token,
            actor_id: row.actor_id,
            authz_version: row.authz_version,
            format: row.format,
            request: row.request,
            attempts: row.attempts,
            artifact_id,
            object_key,
        })
    }

    /// 처리와 임대 연장을 함께 돌린다. 연장이 실패하면 처리를 버린다(트랜잭션은 롤백된다).
    async fn run(&self, claim: &Claim) -> Result<(), JobError> {
        let guard = Mutex::new(());
        tokio::select! {
            result = self.process(claim, &guard) => result,
            () = renew(&self.pool, claim.id, claim.token, &self.config, &guard) => Err(JobError::LeaseLost),
        }
    }

    async fn hit(&self, point: Point) -> Result<(), JobError> {
        match &self.config.hook {
            Some(hook) if hook(point).await == Step::Crash => Err(JobError::Crashed),
            _ => Ok(()),
        }
    }

    async fn process(&self, claim: &Claim, guard: &Mutex<()>) -> Result<(), JobError> {
        let account = load_account(&self.pool, claim.actor_id).await?;
        let actor = actor_from(account)?;
        if !can(&actor, Permission::EmpExport) || actor.authz_version != claim.authz_version {
            return Err(JobError::Denied);
        }
        let format = Format::parse(&claim.format);
        {
            let _renewal = guard.lock().await;
            self.ensure_snapshot(claim, &actor, format.map_or(2000, Format::max_rows))
                .await?;
        }
        let format = format.ok_or_else(|| JobError::Fatal(anyhow!("Unsupported export format")))?;
        let job = sqlx::query!(
            "SELECT snapshot_at, subject_ids FROM export_jobs WHERE id = $1",
            claim.id
        )
        .fetch_one(&self.pool)
        .await?;
        let snapshot_at = job
            .snapshot_at
            .ok_or_else(|| JobError::Fatal(anyhow!("snapshot missing")))?;
        self.hit(Point::Snapshotted).await?;
        if !self.inspect(claim, format).await? {
            self.render_and_publish(claim, &actor, format, snapshot_at)
                .await?;
        }
        self.hit(Point::Published).await?;
        let subject_ids = match job.subject_ids {
            Some(Value::Array(ids)) => ids.iter().map(parse_uuid).collect::<Result<_, _>>()?,
            _ => Vec::new(),
        };
        self.complete(claim, &subject_ids).await
    }

    /// processor.ts:58-149 `ensureSnapshot`. 임대를 가진 경우에만 만든다.
    async fn ensure_snapshot(
        &self,
        claim: &Claim,
        actor: &Actor,
        max_rows: usize,
    ) -> Result<(), JobError> {
        let mut tx = begin(&self.pool).await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            .execute(&mut *tx)
            .await?;
        let locked = sqlx::query_scalar!(
            "SELECT snapshot_at FROM export_jobs WHERE id = $1 AND lease_token = $2 FOR UPDATE",
            claim.id,
            claim.token
        )
        .fetch_optional(&mut *tx)
        .await?;
        match locked {
            None => return Err(JobError::LeaseLost),
            Some(Some(_)) => return Ok(()),
            Some(None) => {}
        }
        let account = sqlx::query_as!(
            Account,
            "SELECT id, employee_id, org_id, active, role_code, data_scope, authz_version
             FROM app_users WHERE id = $1 FOR UPDATE",
            claim.actor_id
        )
        .fetch_optional(&mut *tx)
        .await?;
        if !account
            .as_ref()
            .is_some_and(|row| row.active != 0 && row.authz_version == claim.authz_version)
        {
            return Err(JobError::Denied);
        }
        let (org, employee) = scope_binds(actor)?;
        let filters = parse_filters(&claim.request)?;
        let mut ordinal: i32 = 0;
        let mut last_id: Option<Uuid> = None;
        let mut subject_ids: Vec<Uuid> = Vec::new();
        loop {
            let batch = sqlx::query_file!(
                "src/sql/snapshot_batch.sql",
                org,
                employee,
                filters.selected.as_deref(),
                filters.employee_no,
                filters.name,
                filters.org_id,
                filters.status,
                last_id,
                BUSINESS_TIME_ZONE
            )
            .fetch_all(&mut *tx)
            .await?;
            if batch.is_empty() {
                break;
            }
            if subject_ids.len() + batch.len() > max_rows {
                return Err(JobError::Fatal(anyhow!(
                    "출력 건수가 한도를 초과했습니다. 조건을 좁혀 주세요"
                )));
            }
            let full = batch.len() == 200;
            let mut ordinals = Vec::with_capacity(batch.len());
            let mut ids = Vec::with_capacity(batch.len());
            let mut projected = Vec::with_capacity(batch.len());
            for row in batch {
                let mut value = Map::new();
                value.insert("id".to_owned(), row.id.to_string().into());
                value.insert("employeeNo".to_owned(), row.employee_no.into());
                value.insert("name".to_owned(), row.name.into());
                value.insert("orgId".to_owned(), row.org_id.to_string().into());
                value.insert("orgName".to_owned(), row.org_name.into());
                value.insert("position".to_owned(), row.position.into());
                value.insert("hireDate".to_owned(), row.hire_date.into());
                value.insert("status".to_owned(), row.status.into());
                value.insert("email".to_owned(), row.email.into());
                value.insert("monthlySalary".to_owned(), row.monthly_salary.into());
                value.insert("rowVersion".to_owned(), row.row_version.into());
                ordinal += 1;
                ordinals.push(ordinal);
                ids.push(row.id);
                subject_ids.push(row.id);
                last_id = Some(row.id);
                projected.push(project_employee(actor, Value::Object(value), true));
            }
            sqlx::query!(
                "INSERT INTO export_job_items (job_id, ordinal, employee_id, projected_json)
                 SELECT $1, * FROM UNNEST($2::int4[], $3::uuid[], $4::jsonb[])",
                claim.id,
                &ordinals,
                &ids,
                &projected
            )
            .execute(&mut *tx)
            .await?;
            if !full {
                break;
            }
        }
        if let Some(selected) = &filters.selected {
            let unique: std::collections::BTreeSet<_> = selected.iter().collect();
            if subject_ids.len() != unique.len() {
                return Err(JobError::Denied);
            }
        }
        let subjects: Vec<String> = subject_ids.iter().map(Uuid::to_string).collect();
        sqlx::query!(
            "UPDATE export_jobs SET snapshot_at = now(), subject_ids = $2, projection_version = 1,
                    status = 'RUNNING', updated_at = now()
             WHERE id = $1",
            claim.id,
            json!(subjects)
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// 산출물 처리 1단계. 작업 행을 임대 조건으로 잠그고 기존 파일을 본다. 저장된 크기와 해시로 검증한
    /// 파일이 있으면 `true`(렌더링 없이 완료), 없으면 `false`다. 메타데이터 없는 파일은 이 작업이 `link` 뒤
    /// 커밋 전에 남긴 고아 파일이므로 지운다.
    async fn inspect(&self, claim: &Claim, format: Format) -> Result<bool, JobError> {
        let mut tx = begin(&self.pool).await?;
        lock_job(&mut tx, claim).await?;
        let existing = sqlx::query!(
            "SELECT state, content_type, size, sha256 FROM file_objects WHERE id = $1",
            claim.artifact_id
        )
        .fetch_optional(&mut *tx)
        .await?;
        let file = match self.storage.get(&claim.object_key).await {
            Ok(file) => Some(file),
            Err(error) if error.kind() == ErrorKind::NotFound => None,
            Err(error) => return Err(storage_error(error)),
        };
        let verified = match (file, existing) {
            (None, _) => false,
            (Some(_), None) => {
                self.storage
                    .delete(&claim.object_key)
                    .await
                    .map_err(storage_error)?;
                tracing::warn!(job_id = %claim.id, "export_orphan_artifact_removed");
                false
            }
            (Some(file), Some(row)) => {
                if row.state != "PENDING" || row.content_type != format.content_type() {
                    return Err(JobError::Fatal(anyhow!(
                        "Unexpected existing export artifact"
                    )));
                }
                let (size, sha256) = fingerprint(file).await.map_err(storage_error)?;
                if size != row.size || sha256 != row.sha256 {
                    return Err(JobError::Fatal(anyhow!("Existing artifact hash mismatch")));
                }
                true
            }
        };
        tx.commit().await?;
        Ok(verified)
    }

    /// 2단계 렌더링과 3단계 게시 트랜잭션.
    async fn render_and_publish(
        &self,
        claim: &Claim,
        actor: &Actor,
        format: Format,
        snapshot_at: OffsetDateTime,
    ) -> Result<(), JobError> {
        self.storage.check_marker().await.map_err(storage_error)?;
        let temp = TempDir(self.root.join(format!(".report-{}", Uuid::new_v4())));
        tokio::fs::create_dir(&temp.0)
            .await
            .map_err(storage_error)?;
        let path = temp.0.join(format!("employee-list.{}", format.extension()));
        let rows = sqlx::query_scalar!(
            "SELECT projected_json FROM export_job_items WHERE job_id = $1 ORDER BY ordinal",
            claim.id
        )
        .fetch_all(&self.pool)
        .await?;
        let columns = match rows.first() {
            Some(first) => Columns {
                email: first.get("email").is_some(),
                salary: first.get("monthlySalary").is_some(),
            },
            None => Columns {
                email: can_read_field(actor, Field::Contact, true),
                salary: can_read_field(actor, Field::Salary, true),
            },
        };
        let snapshot_at = iso_string(snapshot_at).map_err(JobError::Fatal)?;
        let job = RenderJob {
            format,
            rows: &rows,
            path: &path,
            snapshot_at: &snapshot_at,
            columns,
        };
        tokio::time::timeout(self.config.render_timeout, self.renderer.render(job))
            .await
            .map_err(|_| JobError::Retryable(anyhow!("render timeout")))?
            .map_err(render_error)?;
        let rendered = tokio::fs::File::open(&path).await.map_err(storage_error)?;
        let (size, sha256) = fingerprint(rendered).await.map_err(storage_error)?;
        self.hit(Point::Rendered).await?;

        let mut tx = begin(&self.pool).await?;
        lock_job(&mut tx, claim).await?;
        self.hit(Point::PublishLocked).await?;
        let existing = sqlx::query!(
            "SELECT state, content_type FROM file_objects WHERE id = $1 FOR UPDATE",
            claim.artifact_id
        )
        .fetch_optional(&mut *tx)
        .await?;
        match existing {
            Some(row) => {
                if row.state != "PENDING" || row.content_type != format.content_type() {
                    return Err(JobError::Fatal(anyhow!("Unexpected export artifact state")));
                }
                sqlx::query!(
                    "UPDATE file_objects SET size = $2, sha256 = $3,
                            waiver_expires_at = now() + interval '30 days'
                     WHERE id = $1",
                    claim.artifact_id,
                    size,
                    sha256
                )
                .execute(&mut *tx)
                .await?;
            }
            None => {
                sqlx::query!(
                    "INSERT INTO file_objects (id, owner_kind, owner_id, original_name, size, content_type,
                         sha256, backend_id, object_key, state, scan_status, waiver_by, waiver_reason,
                         waiver_expires_at)
                     VALUES ($1, 'EXPORT', $2, $3, $4, $5, $6, 'fs', $7, 'PENDING', 'WAIVED',
                         'system:report-renderer', 'APP_GENERATED_REPORT', now() + interval '30 days')",
                    claim.artifact_id,
                    claim.id,
                    format!("employee-list.{}", format.extension()),
                    size,
                    format.content_type(),
                    sha256,
                    claim.object_key
                )
                .execute(&mut *tx)
                .await?;
            }
        }
        sqlx::query!(
            "UPDATE export_jobs SET artifact_id = $2 WHERE id = $1",
            claim.id,
            claim.artifact_id
        )
        .execute(&mut *tx)
        .await?;
        let body = tokio::fs::File::open(&path).await.map_err(storage_error)?;
        let expected = u64::try_from(size).map_err(|error| JobError::Fatal(error.into()))?;
        // put은 표식을 다시 확인하고 hard link로 게시한다. 대상이 있으면 실패하므로 덮어쓰지 않는다.
        let stored = self
            .storage
            .put(&claim.object_key, body, expected)
            .await
            .map_err(storage_error)?;
        if stored.size != expected || stored.sha256 != sha256 {
            return Err(JobError::Fatal(anyhow!("Written artifact hash mismatch")));
        }
        self.hit(Point::Linked).await?;
        tx.commit().await?;
        Ok(())
    }

    /// 4단계: 현재 권한과 대상 범위를 다시 확인하고 임대 조건으로 `SUCCEEDED`를 기록한다(processor.ts:364-407).
    async fn complete(&self, claim: &Claim, subject_ids: &[Uuid]) -> Result<(), JobError> {
        let mut tx = begin(&self.pool).await?;
        lock_job(&mut tx, claim).await?;
        let account = sqlx::query_as!(
            Account,
            "SELECT id, employee_id, org_id, active, role_code, data_scope, authz_version
             FROM app_users WHERE id = $1 FOR UPDATE",
            claim.actor_id
        )
        .fetch_optional(&mut *tx)
        .await?;
        if !account
            .as_ref()
            .is_some_and(|row| row.active != 0 && row.authz_version == claim.authz_version)
        {
            return Err(JobError::Denied);
        }
        let actor = actor_from(account)?;
        if !can(&actor, Permission::EmpExport) {
            return Err(JobError::Denied);
        }
        if !subject_ids.is_empty() {
            let (org, employee) = scope_binds(&actor)?;
            let in_range = sqlx::query_scalar!(
                r#"SELECT count(*) AS "count!" FROM employees
                   WHERE id = ANY($1) AND deleted_at IS NULL
                     AND ($2::uuid IS NULL OR org_id = $2)
                     AND ($3::uuid IS NULL OR id = $3)"#,
                subject_ids,
                org,
                employee
            )
            .fetch_one(&mut *tx)
            .await?;
            if usize::try_from(in_range).ok() != Some(subject_ids.len()) {
                return Err(JobError::Denied);
            }
        }
        sqlx::query!(
            "UPDATE file_objects SET state = 'AVAILABLE' WHERE id = $1",
            claim.artifact_id
        )
        .execute(&mut *tx)
        .await?;
        let updated = sqlx::query!(
            "UPDATE export_jobs SET status = 'SUCCEEDED', artifact_id = $3, error_code = NULL,
                    lease_until = NULL, lease_token = NULL, updated_at = now()
             WHERE id = $1 AND lease_token = $2",
            claim.id,
            claim.token,
            claim.artifact_id
        )
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if updated != 1 {
            return Err(JobError::LeaseLost);
        }
        let subjects: Vec<String> = subject_ids.iter().map(Uuid::to_string).collect();
        sqlx::query!(
            "INSERT INTO audit_events (actor_id, correlation_id, action, outcome, subject_ids, source)
             VALUES ($1, $2, 'export.generate', 'SUCCESS', $3, 'worker')",
            claim.actor_id,
            actor.correlation_id,
            json!(subjects)
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// 처리 결과를 임대 조건으로 기록하고 연속 실패 수를 갱신한다.
    async fn record(&mut self, claim: &Claim, outcome: Result<(), JobError>) -> anyhow::Result<()> {
        match outcome {
            Ok(()) => {
                self.consecutive_failures = 0;
                tracing::info!(job_id = %claim.id, attempt = claim.attempts, "export_succeeded");
            }
            Err(JobError::Denied) => {
                deny(&self.pool, claim).await?;
                tracing::info!(job_id = %claim.id, "export_denied");
            }
            Err(JobError::Fatal(error)) => {
                fail(&self.pool, claim, None).await?;
                tracing::error!(job_id = %claim.id, attempt = claim.attempts, %error, "export_failed");
            }
            Err(JobError::Retryable(error)) => {
                let delay = retry_delay(claim.attempts, rand::random::<f64>());
                fail(&self.pool, claim, Some(delay)).await?;
                self.consecutive_failures += 1;
                if self.consecutive_failures >= self.config.pause_after {
                    self.paused_until = Some(Instant::now() + self.config.pause_for);
                    tracing::warn!(failures = self.consecutive_failures, "export_claim_paused");
                }
                tracing::error!(job_id = %claim.id, attempt = claim.attempts, %error, "export_failed_retryable");
            }
            Err(JobError::LeaseLost) => {
                tracing::warn!(job_id = %claim.id, "export_lease_lost");
            }
            Err(JobError::Crashed) => {}
        }
        Ok(())
    }
}

async fn load_account(pool: &PgPool, id: Uuid) -> Result<Option<Account>, JobError> {
    Ok(sqlx::query_as!(
        Account,
        "SELECT id, employee_id, org_id, active, role_code, data_scope, authz_version
         FROM app_users WHERE id = $1",
        id
    )
    .fetch_optional(pool)
    .await?)
}

/// 작업 행을 임대 조건으로 잠근다. 임대를 잃었으면 [`JobError::LeaseLost`]다.
async fn lock_job(tx: &mut Tx, claim: &Claim) -> Result<(), JobError> {
    sqlx::query_scalar!(
        "SELECT id FROM export_jobs WHERE id = $1 AND lease_token = $2 FOR UPDATE",
        claim.id,
        claim.token
    )
    .fetch_optional(&mut **tx)
    .await?
    .map(|_| ())
    .ok_or(JobError::LeaseLost)
}

/// `renew_every`마다 `lease_token`이 같을 때만 임대를 연장한다. 연장이 실패하면 끝난다.
async fn renew(pool: &PgPool, id: Uuid, token: Uuid, config: &Config, guard: &Mutex<()>) {
    loop {
        tokio::time::sleep(config.renew_every).await;
        let _renewal = guard.lock().await;
        let renewed = sqlx::query!(
            "UPDATE export_jobs SET lease_until = now() + make_interval(secs => $3)
             WHERE id = $1 AND lease_token = $2",
            id,
            token,
            config.lease.as_secs_f64()
        )
        .execute(pool)
        .await;
        match renewed {
            Ok(result) if result.rows_affected() == 1 => {}
            Ok(_) => return,
            Err(error) => {
                tracing::error!(job_id = %id, %error, "export_lease_renew_failed");
                return;
            }
        }
    }
}

/// 4회를 다 쓴 `RUNNING` 행의 임대가 만료되면 실행하지 않고 `FAILED`로 끝낸다.
async fn expire_exhausted(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::query!(
        "UPDATE export_jobs SET status = 'FAILED', error_code = 'GENERATION_FAILED',
                lease_until = NULL, lease_token = NULL, next_run_at = NULL, updated_at = now()
         WHERE id IN (
           SELECT id FROM export_jobs
           WHERE owner = 'rust' AND attempts >= $1 AND status = 'RUNNING' AND lease_until < now()
           FOR UPDATE SKIP LOCKED)",
        MAX_ATTEMPTS
    )
    .execute(pool)
    .await?;
    Ok(())
}

/// processor.ts:151-169 `denyJob`. 임대를 가진 경우에만 `DENIED`와 감사를 남긴다.
async fn deny(pool: &PgPool, claim: &Claim) -> anyhow::Result<()> {
    let mut tx = begin(pool).await?;
    let updated = sqlx::query!(
        "UPDATE export_jobs SET status = 'DENIED', error_code = 'FORBIDDEN',
                lease_until = NULL, lease_token = NULL, next_run_at = NULL, updated_at = now()
         WHERE id = $1 AND lease_token = $2",
        claim.id,
        claim.token
    )
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if updated == 1 {
        sqlx::query!(
            "INSERT INTO audit_events (actor_id, correlation_id, action, outcome, source)
             VALUES ($1, $2, 'export.generate', 'DENIED', 'worker')",
            claim.actor_id,
            Uuid::new_v4()
        )
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(())
}

/// 실패 기록. `retry`가 있고 시도가 남았으면 그 지연 뒤 다시 잡히는 `FAILED`, 아니면 `attempts = 4`인 종료 `FAILED`다.
async fn fail(pool: &PgPool, claim: &Claim, retry: Option<Duration>) -> anyhow::Result<()> {
    let delay = retry.filter(|_| claim.attempts < MAX_ATTEMPTS);
    sqlx::query!(
        "UPDATE export_jobs SET status = 'FAILED', error_code = 'GENERATION_FAILED',
                attempts = CASE WHEN $3::float8 IS NULL THEN $4 ELSE attempts END,
                next_run_at = CASE WHEN $3::float8 IS NULL THEN NULL
                                   ELSE now() + make_interval(secs => $3::float8) END,
                lease_until = NULL, lease_token = NULL, updated_at = now()
         WHERE id = $1 AND lease_token = $2",
        claim.id,
        claim.token,
        delay.map(|delay| delay.as_secs_f64()),
        MAX_ATTEMPTS
    )
    .execute(pool)
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn retry_delay_matches_pg_boss_ranges() {
        for (attempt, low) in [(1, 5.0), (2, 10.0), (3, 20.0)] {
            assert_eq!(retry_delay(attempt, 0.0).as_secs_f64(), low);
            assert!(retry_delay(attempt, 0.999_999).as_secs_f64() < low * 2.0);
        }
    }

    #[test]
    fn iso_string_matches_to_iso_string() {
        let at = time::macros::datetime!(2027-01-31 23:59:58.123456 +09:00);
        assert_eq!(iso_string(at).unwrap(), "2027-01-31T14:59:58.123Z");
        let whole = time::macros::datetime!(2027-02-01 00:00:00 UTC);
        assert_eq!(iso_string(whole).unwrap(), "2027-02-01T00:00:00.000Z");
    }

    #[test]
    fn object_key_uses_utc_year_and_month() {
        let id = Uuid::nil();
        let at = time::macros::datetime!(2027-01-31 23:59:59 UTC);
        assert_eq!(
            object_key(at, id),
            "2027/01/00000000-0000-0000-0000-000000000000"
        );
    }
}

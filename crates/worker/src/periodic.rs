//! 리더 1개만 실행하는 주기 작업(파일 삭제, 채팅 보관, 조직개편 적용).
//! TS `apps/worker/index.ts:20-38` `tick`과 같은 주기다. 출력 발송(`dispatchPendingExports`)은 Rust Worker가
//! `export_jobs`를 직접 선점하므로 없다.

use std::time::{Duration, Instant};

use anyhow::anyhow;
use ax_groupware::storage::FsStorage;
use ax_kernel::lock::sha256_key;
use sqlx::{Connection, PgPool};

/// 리더 잠금 키 문자열. TS 잠금 키와 겹치지 않는다.
pub const LEADER_KEY: &str = "ax-worker:periodic";

/// 다음 실행 시각. 프로세스마다 하나다.
#[derive(Debug, Clone)]
pub struct Periodic {
    next_chat_cleanup: Instant,
    next_reorganization: Instant,
}

impl Default for Periodic {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            next_chat_cleanup: now,
            next_reorganization: now,
        }
    }
}

/// `pg_try_advisory_lock` 리더일 때만 한 번 실행한다. 리더였으면 `true`다. 잠금은 풀에서 떼어 낸 전용 연결에
/// 잡고 끝나면 연결을 닫아 푼다(작업이 중간에 버려져도 연결이 닫히며 풀린다).
/// 한 단계가 실패하면 TS처럼 남은 단계를 건너뛰고 오류를 돌려준다. 다음 실행 시각은 성공한 단계만 바뀐다.
pub async fn tick(
    pool: &PgPool,
    storage: &FsStorage,
    state: &mut Periodic,
) -> anyhow::Result<bool> {
    let mut leader = pool.acquire().await?.detach();
    let locked = sqlx::query_scalar!("SELECT pg_try_advisory_lock($1)", sha256_key(LEADER_KEY))
        .fetch_one(&mut leader)
        .await?
        .unwrap_or(false);
    let result = if locked {
        run(pool, storage, state).await
    } else {
        Ok(())
    };
    let _ = leader.close().await;
    result.map(|()| locked)
}

async fn run(pool: &PgPool, storage: &FsStorage, state: &mut Periodic) -> anyhow::Result<()> {
    delete_pending_files(pool, storage).await?;
    if Instant::now() >= state.next_chat_cleanup {
        let removed = ax_groupware::chat::prune_expired(pool)
            .await
            .map_err(|problem| anyhow!("chat prune failed: {}", problem.code))?;
        state.next_chat_cleanup = Instant::now()
            + if removed == 1000 {
                Duration::from_secs(5)
            } else {
                Duration::from_secs(60)
            };
    }
    if Instant::now() >= state.next_reorganization {
        ax_org::reorganization::apply_due(pool)
            .await
            .map_err(|problem| anyhow!("reorganization apply failed: {}", problem.code))?;
        state.next_reorganization = Instant::now() + Duration::from_secs(60);
    }
    Ok(())
}

/// `packages/server/jobs/queue.ts:36-50` `deletePendingFiles`: `DELETE_PENDING` 20건의 객체를 지우고 `DELETED`로 바꾼다.
pub async fn delete_pending_files(pool: &PgPool, storage: &FsStorage) -> anyhow::Result<()> {
    let files = sqlx::query!(
        "SELECT id, object_key FROM file_objects WHERE state = 'DELETE_PENDING' LIMIT 20"
    )
    .fetch_all(pool)
    .await?;
    for file in files {
        storage.delete(&file.object_key).await?;
        sqlx::query!(
            "UPDATE file_objects SET state = 'DELETED' WHERE id = $1",
            file.id
        )
        .execute(pool)
        .await?;
    }
    Ok(())
}

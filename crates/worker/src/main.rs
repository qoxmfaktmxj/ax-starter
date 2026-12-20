//! ax-worker 진입점. 5초마다 주기 작업(리더 1개)을 돌리고, 출력 작업을 한 번에 1건씩 선점해 처리한다.
//! SIGTERM, SIGINT를 받으면 새 선점을 멈추고 진행 중인 작업을 30초까지 기다린 뒤 끝낸다
//! (TS `boss.stop({ graceful: true, timeout: 30000 })`). 끝내지 못한 작업은 임대가 만료되면 다시 선점된다.

use std::{env, path::PathBuf, str::FromStr, sync::Arc, time::Duration};

use anyhow::Context;
use ax_groupware::storage::FsStorage;
use ax_worker::{
    exports::{Config, Exporter, ReportRenderer},
    periodic::{self, Periodic},
};
use sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use tokio::sync::watch;

/// pg-boss 소비자의 `pollingIntervalSeconds: 2`(`packages/server/jobs/queue.ts:55`).
const POLL: Duration = Duration::from_secs(2);
const TICK: Duration = Duration::from_secs(5);
const GRACE: Duration = Duration::from_secs(30);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    let url = env::var("DATABASE_URL").context("DATABASE_URL is required")?;
    let root = PathBuf::from(
        env::var("FILE_ROOT")
            .ok()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| "/data/files".to_owned()),
    );
    // TS `packages/server/db/index.ts`와 같은 한도(연결 5개, 문장 5초).
    let options = PgConnectOptions::from_str(&url)?.options([("statement_timeout", "5000")]);
    let pool = PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(options)
        .await?;
    let (stop, stopped) = watch::channel(false);

    let periodic_task = {
        let pool = pool.clone();
        let storage = FsStorage::new(root.clone());
        let mut stopped = stopped.clone();
        tokio::spawn(async move {
            let mut state = Periodic::default();
            let mut timer = tokio::time::interval(TICK);
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = stopped.changed() => break,
                    _ = timer.tick() => {
                        if let Err(error) = periodic::tick(&pool, &storage, &mut state).await {
                            tracing::error!(%error, "worker_tick_failed");
                        }
                    }
                }
            }
        })
    };

    let export_task = {
        let mut exporter = Exporter::new(
            pool.clone(),
            root,
            Arc::new(ReportRenderer),
            Config::default(),
        );
        let mut stopped = stopped.clone();
        tokio::spawn(async move {
            while !*stopped.borrow() {
                let idle = match exporter.claim_and_run().await {
                    Ok(true) => false,
                    Ok(false) => true,
                    Err(error) => {
                        tracing::error!(%error, "export_claim_failed");
                        true
                    }
                };
                if idle {
                    tokio::select! {
                        _ = stopped.changed() => {}
                        () = tokio::time::sleep(POLL) => {}
                    }
                }
            }
        })
    };

    tracing::info!("worker started");
    shutdown_signal().await;
    tracing::info!("worker stopping");
    let _ = stop.send(true);
    let _ = periodic_task.await;
    let abort = export_task.abort_handle();
    if tokio::time::timeout(GRACE, export_task).await.is_err() {
        abort.abort();
        tracing::warn!("export job abandoned at shutdown; lease will expire");
    }
    pool.close().await;
    Ok(())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => signal,
                Err(error) => {
                    tracing::error!(%error, "SIGTERM handler unavailable");
                    let _ = tokio::signal::ctrl_c().await;
                    return;
                }
            };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

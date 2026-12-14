//! `LISTEN ax_chat_events`(TS chat-gateway.ts:44-77 `listen()`).
//!
//! 연결 시도는 5초까지 기다린다(TS `connectionTimeoutMillis: 5000`). 연결되면 알림을 받는 동안 `listening`이다.
//! 연결을 잃거나 연결하지 못하면 `listening`을 끄고 모든 WebSocket을 1012로 닫은 뒤 1초 뒤 다시 연결한다.

use std::{sync::Arc, time::Duration};

use sqlx::{
    PgPool,
    postgres::{PgListener, PgPoolOptions},
};

use super::live::Hub;

const CHANNEL: &str = "ax_chat_events";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RETRY: Duration = Duration::from_secs(1);

/// TS처럼 API 풀과 따로 연결 하나를 쓴다(`PgListener::connect`와 같은 1개짜리 풀, API 풀의 접속 옵션).
async fn connect(hub: &Hub) -> Result<PgListener, sqlx::Error> {
    let options = (*hub.pool().connect_options()).clone();
    let pool: PgPool = PgPoolOptions::new()
        .max_connections(1)
        .max_lifetime(None)
        .idle_timeout(None)
        .connect_with(options)
        .await?;
    let mut listener = PgListener::connect_with(&pool).await?;
    listener.listen(CHANNEL).await?;
    Ok(listener)
}

pub(super) async fn run(hub: Arc<Hub>) {
    loop {
        match tokio::time::timeout(CONNECT_TIMEOUT, connect(&hub)).await {
            Ok(Ok(mut listener)) => {
                hub.connected();
                tracing::info!("chat_listen");
                loop {
                    // try_recv는 연결이 끊기면 Ok(None)을 돌려주고 다시 연결하지 않는다.
                    match listener.try_recv().await {
                        Ok(Some(notification)) => hub.notified(notification.payload()),
                        Ok(None) => {
                            tracing::warn!("chat listener lost");
                            break;
                        }
                        Err(error) => {
                            tracing::warn!(%error, "chat listener lost");
                            break;
                        }
                    }
                }
            }
            Ok(Err(error)) => tracing::warn!(%error, "chat listener connect failed"),
            Err(_) => tracing::warn!("chat listener connect timed out"),
        }
        hub.lost();
        tokio::time::sleep(RETRY).await;
    }
}

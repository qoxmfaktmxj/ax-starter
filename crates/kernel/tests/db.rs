#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `db::begin`은 부른 쪽이 BEGIN 응답을 기다리다 버려져도(클라이언트 끊김, 시간 한도) 풀에 연결을
//! 열린 트랜잭션으로 돌려주지 않는다. sqlx 0.8.6 `PgTransactionManager::begin`은 BEGIN을 보낸 뒤
//! 응답 전에 버려지면 `transaction_depth`가 0이라 ROLLBACK을 넣지 않는다. 그 연결을 다음에 받은
//! 요청의 `SET TRANSACTION ISOLATION LEVEL`은 "must be called before any query"로 실패했다(500).

use std::{
    pin::pin,
    task::{Context, Poll, Waker},
    time::Duration,
};

use ax_kernel::{Config, db};
use sqlx::{Connection, PgConnection, PgPool};

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("DATABASE_URL")
}

async fn pool() -> PgPool {
    let url = database_url();
    let config = Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "DATABASE_URL" => Some(url.clone()),
        _ => None,
    })
    .unwrap();
    db::connect(&config).await.unwrap()
}

async fn backend_state(monitor: &mut PgConnection, pid: i32) -> Option<String> {
    sqlx::query_scalar("SELECT state FROM pg_stat_activity WHERE pid = $1")
        .bind(pid)
        .fetch_optional(monitor)
        .await
        .unwrap()
        .flatten()
}

/// 붙잡지 않은 연결 하나가 풀로 돌아와 쉴 때까지 기다린다.
async fn until_idle(pool: &PgPool) {
    for _ in 0..500 {
        if pool.num_idle() == 1 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!(
        "연결이 풀로 돌아오지 않았습니다(size {}, idle {})",
        pool.size(),
        pool.num_idle()
    );
}

/// BEGIN이 서버에서 실행된 뒤(idle in transaction) 응답을 읽기 전에 `db::begin`을 버린다.
/// 응답까지 읽어 끝나 버렸으면 다시 한다.
async fn cancel_after_begin_reaches_server(pool: &PgPool, monitor: &mut PgConnection, pid: i32) {
    let mut waker_cx = Context::from_waker(Waker::noop());
    for _ in 0..5 {
        let mut begin = pin!(db::begin(pool));
        for _ in 0..100 {
            if let Poll::Ready(tx) = begin.as_mut().poll(&mut waker_cx) {
                drop(tx);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
            if backend_state(monitor, pid).await.as_deref() == Some("idle in transaction") {
                return;
            }
        }
        until_idle(pool).await;
    }
    panic!("BEGIN 응답 전에 버리는 상황을 만들지 못했습니다");
}

#[tokio::test(flavor = "multi_thread")]
async fn cancelled_begin_does_not_leave_the_pooled_connection_in_a_transaction() {
    let pool = pool().await;
    let mut monitor = PgConnection::connect(&database_url()).await.unwrap();
    // connect가 시험한 연결이 늦게 돌아오면 연결이 둘일 수 있다. 하나만 남기고 붙잡아 둔다.
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut held = Vec::new();
    while pool.num_idle() > 1 {
        held.push(pool.acquire().await.unwrap());
    }
    let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&pool)
        .await
        .unwrap();
    until_idle(&pool).await;

    cancel_after_begin_reaches_server(&pool, &mut monitor, pid).await;
    until_idle(&pool).await;

    // 다음 요청: 세션 확인처럼 풀에서 바로 읽고, 조직 개요처럼 읽기 전용 트랜잭션을 연다.
    let next: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(next, pid, "같은 연결을 다시 받아야 한다");
    until_idle(&pool).await;
    let mut tx = db::begin(&pool).await.unwrap();
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .expect("버려진 BEGIN의 트랜잭션이 남아 있으면 안 된다");
    let same: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(same, pid, "같은 연결에서 트랜잭션을 열어야 한다");
    tx.commit().await.unwrap();
    until_idle(&pool).await;
    assert_eq!(
        backend_state(&mut monitor, pid).await.as_deref(),
        Some("idle")
    );
    drop(held);
}

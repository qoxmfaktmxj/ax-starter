use std::{str::FromStr, time::Duration};

use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};

use crate::Config;

pub type Tx = sqlx::Transaction<'static, sqlx::Postgres>;

/// TS `packages/server/db/index.ts`와 같은 한도(연결 5개, 문장 5초)로 연결한다.
pub async fn connect(config: &Config) -> Result<PgPool, sqlx::Error> {
    let options =
        PgConnectOptions::from_str(&config.database_url)?.options([("statement_timeout", "5000")]);
    PgPoolOptions::new()
        .max_connections(5)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(options)
        .await
}

/// 요청 경로의 트랜잭션 시작. `pool.begin()` 대신 쓴다.
/// sqlx 0.8.6은 BEGIN 응답을 기다리던 future가 버려지면(클라이언트 끊김, 시간 한도)
/// `transaction_depth`가 아직 0이라 ROLLBACK을 넣지 않고, 연결이 열린 트랜잭션인 채로 풀에 돌아간다.
/// 그래서 BEGIN은 별도 작업에서 끝낸다. 부른 쪽이 버려지면 그 작업의 `Tx`가 버려지며 ROLLBACK된다.
pub async fn begin(pool: &PgPool) -> Result<Tx, sqlx::Error> {
    let pool = pool.clone();
    tokio::spawn(async move { pool.begin().await })
        .await
        .map_err(|error| sqlx::Error::Io(std::io::Error::other(error)))?
}

/// DB 오류는 원인을 로그에만 남기고 500으로 바꾼다.
pub fn db_error(error: &sqlx::Error) -> crate::ApiProblem {
    tracing::error!(%error, "database query failed");
    crate::ApiProblem::internal()
}

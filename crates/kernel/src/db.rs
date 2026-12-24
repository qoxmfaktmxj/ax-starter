use std::{str::FromStr, time::Duration};

use sqlx::{
    PgPool,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use tracing::Instrument as _;

use crate::{ApiProblem, Config};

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
/// 작업은 요청 ID와 현재 추적 span을 이어 받는다. 작업이 패닉하면 `WorkerCrashed`(호출 측에서 500)다.
#[expect(
    clippy::disallowed_methods,
    reason = "pool.begin()을 허용하는 유일한 곳"
)]
pub async fn begin(pool: &PgPool) -> Result<Tx, sqlx::Error> {
    let pool = pool.clone();
    crate::layers::spawn_in_request(async move { pool.begin().await }.in_current_span())
        .await
        .map_err(|_| sqlx::Error::WorkerCrashed)?
}

/// 성공이면 커밋하고 오류면 롤백한다. 원래 오류를 돌려주려고 롤백 실패는 로그만 남긴다(연결은 풀이 버린다).
pub async fn finish<T>(tx: Tx, result: Result<T, ApiProblem>) -> Result<T, ApiProblem> {
    match result {
        Ok(value) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(value)
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            Err(problem)
        }
    }
}

/// DB 오류는 원인을 로그에만 남기고 500으로 바꾼다.
pub fn db_error(error: &sqlx::Error) -> ApiProblem {
    tracing::error!(%error, "database query failed");
    ApiProblem::internal()
}

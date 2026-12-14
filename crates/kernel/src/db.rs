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

/// DB 오류는 원인을 로그에만 남기고 500으로 바꾼다.
pub(crate) fn db_error(error: &sqlx::Error) -> crate::ApiProblem {
    tracing::error!(%error, "database query failed");
    crate::ApiProblem::internal()
}

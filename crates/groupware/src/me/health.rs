//! 상태 확인. TS `apps/web/app/api/health/{live,ready}/route.ts`.

use std::sync::Arc;

use ax_kernel::Config;
use axum::{Json, extract::State, http::StatusCode};
use serde::Serialize;
use sqlx::PgPool;

use crate::storage;

#[derive(Serialize)]
pub(super) struct Health {
    status: &'static str,
}

pub(super) async fn live() -> Json<Health> {
    Json(Health { status: "ok" })
}

/// DB 연결과 파일 저장소 표식을 확인한다. 실패 원인은 응답에 넣지 않는다.
pub(super) async fn ready(
    State(pool): State<PgPool>,
    State(cfg): State<Arc<Config>>,
) -> (StatusCode, Json<Health>) {
    let checked = match sqlx::query_scalar!("SELECT 1").fetch_one(&pool).await {
        Ok(_) => storage::check_marker(&cfg.file_root)
            .await
            .map_err(|error| error.to_string()),
        Err(error) => Err(error.to_string()),
    };
    match checked {
        Ok(()) => (StatusCode::OK, Json(Health { status: "ready" })),
        Err(error) => {
            tracing::warn!(%error, "readiness check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(Health {
                    status: "unavailable",
                }),
            )
        }
    }
}

//! 사원 첨부. TS `packages/server/files/service.ts`, `apps/web/app/api/employees/[id]/files/route.ts`,
//! `apps/web/app/api/files/[id]/route.ts`, `apps/web/app/api/files/[id]/content/route.ts`.

mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::{Config, layers};
use axum::extract::FromRef;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

pub use service::{ScanVerdict, apply_scan_result};

/// route `employees/[id]/files`:20-28 multipart 본문 상한 5 MiB + 32 KiB. 파일 크기(5 MiB)는 TS처럼
/// 권한과 사원 확인 뒤 service가 판정하므로 계층의 파일 한도도 본문 한도와 같게 둔다.
const UPLOAD_BODY_MAX: usize = 5 * 1024 * 1024 + 32 * 1024;

/// 공통 계층(`layers::standard`)을 쓰는 조회, 내려받기, 삭제.
pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::list))
        .routes(routes!(routes::download))
        .routes(routes!(routes::delete))
}

/// 업로드. 공통 2 MiB 한도와 30초 504 대신 `layers::upload`(413 FILE_TOO_LARGE, 30초 503 RETRY)를 이미
/// 씌워 돌려준다. 서버는 이 라우터를 `layers::standard` 밖에서 합친다.
pub(crate) fn upload_router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    let (router, contract) = OpenApiRouter::new()
        .routes(routes!(routes::upload))
        .split_for_parts();
    OpenApiRouter::with_openapi(contract).merge(OpenApiRouter::from(layers::upload(
        router,
        UPLOAD_BODY_MAX,
        UPLOAD_BODY_MAX,
    )))
}

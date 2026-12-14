//! 화면이 공통으로 부르는 조회. TS `apps/web/app/api/{me,runtime-config,desktop-reviewer}/route.ts`.

mod health;

use std::{collections::BTreeMap, sync::Arc};

use ax_auth::{
    context::{self, Reviewer},
    policy::{self, Field, FieldGrant},
};
use ax_kernel::{
    ApiProblem, Config,
    actor::{DataScope, Permission},
};
use axum::{
    Json,
    extract::{FromRef, State},
    http::{HeaderMap, header},
    response::IntoResponse,
    routing::get,
};
use serde::Serialize;
use sqlx::PgPool;
use utoipa_axum::router::OpenApiRouter;
use uuid::Uuid;

/// TS `packages/core/brand.ts` `BRAND_NAME`.
const BRAND_NAME: &str = "AX Starter";

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .route("/api/me", get(me))
        .route("/api/runtime-config", get(runtime_config))
        .route("/api/desktop-reviewer", get(desktop_reviewer))
        .route("/api/health/live", get(health::live))
        .route("/api/health/ready", get(health::ready))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Me {
    actor_id: Uuid,
    /// TS `[...ctx.permissions]`와 같은 순서(화면이 이 순서로 나열한다).
    permissions: Vec<Permission>,
    fields: BTreeMap<Field, FieldGrant>,
    data_scope: DataScope,
}

/// 현재 업무 계정의 권한, 필드 권한, 행 범위.
async fn me(
    State(pool): State<PgPool>,
    State(cfg): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<Me>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &cfg).await?;
    Ok(Json(Me {
        actor_id: actor.actor_id,
        fields: policy::for_role(&actor.role_code).field_grants,
        permissions: policy::ordered_permissions(&actor.role_code),
        data_scope: actor.data_scope,
    }))
}

#[derive(Serialize)]
struct RuntimeConfig {
    brand: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<String>,
}

/// 인증 없이 열린다. 실행 프로필은 가상 데이터 프로필(local/test)일 때만 알려 준다.
async fn runtime_config(State(cfg): State<Arc<Config>>) -> Json<RuntimeConfig> {
    Json(RuntimeConfig {
        brand: BRAND_NAME,
        profile: cfg.is_fixture().then(|| cfg.profile.clone()),
    })
}

/// 기기 연결 화면이 SSO 로그인, 권한 없음, 승인 가능 중 무엇을 보여 줄지 정한다.
async fn desktop_reviewer(
    State(pool): State<PgPool>,
    State(cfg): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, ApiProblem> {
    let reviewer: Reviewer = context::desktop_reviewer(&pool, &headers, &cfg).await?;
    Ok((
        [(header::CACHE_CONTROL, "private, no-store")],
        Json(reviewer),
    ))
}

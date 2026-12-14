//! 업무 계정(`app_users`)의 본인 설정. TS `packages/server/home/service.ts`의 `getHomeMode`, `setHomeMode`.
//! `app_users` 쓰기는 ax-auth가 소유한다(모듈 계획 0.7).

use ax_kernel::{ApiProblem, actor::Actor, db::db_error};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::ToSchema;

// 홈 화면 방식(TS `packages/contracts/home.ts` `HomeMode`). OpenAPI 계약에 설명이 들어가지 않도록
// 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub enum HomeMode {
    Portal,
    Work,
}

impl HomeMode {
    /// TS `homeModes` 순서의 값 이름.
    pub const NAMES: [&'static str; 2] = ["portal", "work"];

    /// [`Self::NAMES`]의 값 이름을 읽는다.
    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "portal" => Some(Self::Portal),
            "work" => Some(Self::Work),
            _ => None,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Portal => "portal",
            Self::Work => "work",
        }
    }
}

/// home/service.ts:19-22 `modeOf`: 요청 시점 권한 버전의 활성 계정이 없으면 403.
fn mode_of(row: Option<String>) -> Result<HomeMode, ApiProblem> {
    let mode = row.ok_or_else(|| ApiProblem::forbidden("업무 계정 정보가 변경되었습니다"))?;
    // DB enum `home_mode`는 두 값뿐이다.
    HomeMode::from_name(&mode).ok_or_else(ApiProblem::internal)
}

/// TS `getHomeMode`(home/service.ts:24).
pub async fn home_mode(pool: &PgPool, actor: &Actor) -> Result<HomeMode, ApiProblem> {
    let row = sqlx::query_file_scalar!(
        "src/sql/accounts/home_mode.sql",
        actor.actor_id,
        actor.authz_version
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?;
    mode_of(row)
}

/// TS `setHomeMode`(home/service.ts:32). 입력 검증(`homeModeUpdate.parse`)은 호출 측이 먼저 한다.
pub async fn set_home_mode(
    pool: &PgPool,
    actor: &Actor,
    mode: HomeMode,
) -> Result<HomeMode, ApiProblem> {
    let row = sqlx::query_file_scalar!(
        "src/sql/accounts/set_home_mode.sql",
        actor.actor_id,
        actor.authz_version,
        mode.name()
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?;
    mode_of(row)
}

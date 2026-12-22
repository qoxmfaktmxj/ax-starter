//! 업무 계정(`app_users`)의 본인 설정. TS `packages/server/home/service.ts`의 `getHomeMode`, `setHomeMode`.
//! `app_users` 쓰기는 ax-auth가 소유한다(모듈 계획 0.7). 조직 화면의 계정-사원 연결(`link_employee`)도 여기 있다.

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{Tx, db_error},
};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::context::PASSWORD_ISSUER;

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

/// 계정의 사원 연결을 바꾼다(TS organization/service.ts:235-242). 호출 측은 계정 행을 잠그고
/// 행 버전(`expected_row_version`)을 확인한 뒤 부른다. 행 버전은 그 값 + 1, 권한 버전은 1 올린다.
pub async fn link_employee(
    tx: &mut Tx,
    account_id: Uuid,
    employee_id: Option<Uuid>,
    expected_row_version: i32,
) -> Result<(), ApiProblem> {
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = expected_row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    sqlx::query_file!(
        "src/sql/accounts/link_employee.sql",
        account_id,
        employee_id,
        next
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

/// 퇴직 처리에서 사원과 연결 계정을 잠근 다음 해당 시점의 계정만 비활성화하고 로그인 세션을 지운다.
pub async fn deactivate_employee_accounts(
    tx: &mut Tx,
    employee_id: Uuid,
    accounts: &[Uuid],
) -> Result<(), ApiProblem> {
    sqlx::query!(
        "UPDATE app_users SET active=0, authz_version=authz_version+1, row_version=row_version+1
         WHERE employee_id=$1 AND id=ANY($2::uuid[])",
        employee_id,
        accounts
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    // 계정을 다시 활성화해도 퇴직 전 세션이 살아나지 않게 한다. 연결 규칙은 context.rs의 lookup과 같다.
    sqlx::query!(
        r#"DELETE FROM session s USING account a, "user" u, app_users au
         WHERE a.user_id = s.user_id AND u.id = s.user_id
           AND au.employee_id = $1 AND au.id = ANY($2::uuid[])
           AND CASE WHEN au.issuer = $3
                 THEN a.provider_id = 'credential' AND u.username = au.subject
                 ELSE a.provider_id = 'local-oidc' AND a.account_id = au.subject END"#,
        employee_id,
        accounts,
        PASSWORD_ISSUER
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

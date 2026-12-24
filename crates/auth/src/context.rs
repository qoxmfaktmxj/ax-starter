//! 업무 API의 요청 컨텍스트. TS `packages/server/auth/context.ts` `resolveRequestContext`와 같다.

use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, DataScope},
    http, layers,
};
use axum::{
    extract::Request,
    http::{HeaderMap, StatusCode, header},
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    policy,
    session::{self, RefreshMode, db_error},
};

/// 비밀번호 계정이 찾는 `app_users.issuer`(TS `PASSWORD_ISSUER`).
pub const PASSWORD_ISSUER: &str = "local-password";

const NO_ACCOUNT: &str = "업무 계정이 없습니다";

/// 요청의 세션으로 업무 계정을 찾는다. 세션이 없으면 401, 업무 계정이 없거나 비활성이거나
/// 접근 범위가 ALL, ORG, SELF가 아니면 403이다. 오류와 Actor의 correlation id는 요청 ID와 같다.
pub async fn resolve(
    pool: &PgPool,
    headers: &HeaderMap,
    cfg: &Config,
) -> Result<Actor, ApiProblem> {
    let correlation_id = correlation_id(headers);
    lookup(pool, headers, cfg, correlation_id)
        .await
        .map_err(|mut problem| {
            problem.correlation_id = correlation_id;
            problem
        })
}

/// JSON 쓰기 요청의 공통 확인. 출처(403), JSON 형식(422), 세션과 업무 계정(401/403) 순서다.
pub async fn command_actor(
    pool: &PgPool,
    cfg: &Config,
    headers: &HeaderMap,
) -> Result<Actor, ApiProblem> {
    http::assert_same_origin(headers, cfg)?;
    http::assert_json(headers)?;
    resolve(pool, headers, cfg).await
}

/// [`command_actor`]로 확인한 뒤 본문을 읽는다. JSON이 아닌 본문은 null이고 업무 검사가 422로 거절한다.
pub async fn command_body(
    pool: &PgPool,
    cfg: &Config,
    request: Request,
) -> Result<(Actor, Value), ApiProblem> {
    let actor = command_actor(pool, cfg, request.headers()).await?;
    Ok((actor, http::read_json_or_null(request).await?))
}

/// 공통 계층이 넣은 `x-request-id`. 계층 밖에서 부르면 새 값을 만든다.
fn correlation_id(headers: &HeaderMap) -> Uuid {
    headers
        .get("x-request-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .or_else(layers::request_id)
        .unwrap_or_else(Uuid::new_v4)
}

async fn lookup(
    pool: &PgPool,
    headers: &HeaderMap,
    cfg: &Config,
    correlation_id: Uuid,
) -> Result<Actor, ApiProblem> {
    let resolved = session::resolve(pool, headers, cfg, RefreshMode::Internal).await?;
    let Some(session) = resolved.session else {
        return Err(ApiProblem::unauthorized());
    };
    // 두 provider를 가진 사용자는 먼저 만든 계정을 쓴다(TS와 같은 정렬).
    let linked = sqlx::query!(
        r#"SELECT a.provider_id, a.account_id, u.username
           FROM account a JOIN "user" u ON u.id = a.user_id
           WHERE a.user_id = $1 AND a.provider_id IN ('local-oidc', 'credential')
           ORDER BY a.created_at, a.id
           LIMIT 1"#,
        session.user_id
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::forbidden(NO_ACCOUNT))?;
    // 비밀번호 계정은 아이디로, OIDC 계정은 IdP subject로 업무 계정을 찾는다.
    let (issuer, subject) = if linked.provider_id == "credential" {
        (PASSWORD_ISSUER, linked.username.unwrap_or_default())
    } else {
        (cfg.oidc_issuer.as_str(), linked.account_id)
    };
    if subject.is_empty() {
        return Err(ApiProblem::forbidden(NO_ACCOUNT));
    }
    let row = sqlx::query!(
        "SELECT id, employee_id, org_id, active, role_code, data_scope, authz_version
         FROM app_users WHERE issuer = $1 AND subject = $2 LIMIT 1",
        issuer,
        subject
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::forbidden(NO_ACCOUNT))?;
    if row.active == 0 {
        return Err(ApiProblem::forbidden("활성화된 업무 계정이 아닙니다"));
    }
    let data_scope = match row.data_scope.as_str() {
        "ALL" => DataScope::All,
        "ORG" => DataScope::Org,
        "SELF" => DataScope::SelfOnly,
        _ => return Err(ApiProblem::forbidden("지원하지 않는 접근 범위입니다")),
    };
    Ok(Actor {
        actor_id: row.id,
        user_id: session.user_id,
        session_id: session.id,
        permissions: policy::for_role(&row.role_code).permissions,
        role_code: row.role_code,
        data_scope,
        org_id: row.org_id,
        employee_id: row.employee_id,
        authz_version: row.authz_version,
        correlation_id,
    })
}

// 기기 연결 화면의 승인자 상태. TS `packages/server/auth/auth.ts` `Reviewer`와 같은 JSON이다.
// OpenAPI 계약(/api/desktop-reviewer)에 설명이 들어가지 않도록 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum Reviewer {
    SignIn,
    Forbidden,
    Ready { account: String },
}

/// TS `getDesktopReviewer`: 데스크톱이 아닌 브라우저 세션, 그 세션 사용자의 `local-oidc` 계정,
/// 활성 업무 계정이 모두 있어야 ready다. 업무 계정 확인이 401/403이면 forbidden이다.
pub async fn desktop_reviewer(
    pool: &PgPool,
    headers: &HeaderMap,
    cfg: &Config,
) -> Result<Reviewer, ApiProblem> {
    if !headers.contains_key(header::COOKIE) || headers.contains_key(header::AUTHORIZATION) {
        return Ok(Reviewer::SignIn);
    }
    let resolved = session::resolve(pool, headers, cfg, RefreshMode::Internal).await?;
    let Some(browser) = resolved.session else {
        return Ok(Reviewer::SignIn);
    };
    let linked = sqlx::query_scalar!(
        "SELECT a.account_id FROM account a JOIN session s ON s.user_id = a.user_id
         WHERE a.user_id = $1 AND s.id = $2 AND s.desktop_authorized = false
           AND a.provider_id = 'local-oidc'
         LIMIT 1",
        browser.user_id,
        browser.id
    )
    .fetch_optional(pool)
    .await
    .map_err(|error| db_error(&error))?;
    let Some(account) = linked else {
        return Ok(Reviewer::SignIn);
    };
    match resolve(pool, headers, cfg).await {
        Ok(_) => Ok(Reviewer::Ready { account }),
        Err(problem)
            if matches!(
                problem.status,
                StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
            ) =>
        {
            Ok(Reviewer::Forbidden)
        }
        Err(problem) => Err(problem),
    }
}

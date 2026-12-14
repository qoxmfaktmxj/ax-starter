//! 재인가 쓰기. TS `packages/server/approvals/service.ts`의 `approvalActor`(:62-79), `has`(:80-82),
//! `requireGrant`(:83-89), `approvalWrite`(:90-111)와 같다.
//!
//! 역할 정책은 ax-auth 소유다(크레이트 방향 kernel < auth). 커널은 정책을 import하지 않고
//! 호출 측이 [`RolePolicy`] 함수(`|role: &str| ax_auth::policy::for_role(role).permissions`)를 넘긴다.
//! 재조회한 Actor의 `permissions`에는 그 함수가 낸 현재 역할 정책이 들어간다.

use std::{collections::BTreeSet, future::Future};

use axum::http::StatusCode;
use sqlx::PgPool;

use crate::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    lock,
};

/// 역할 코드의 현재 업무 권한(TS `policyForRole(roleCode).permissions`).
pub type RolePolicy = fn(&str) -> BTreeSet<Permission>;

/// `app_users` 재조회 행 잠금 수준.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RowLock {
    /// 잠그지 않는다. TS `approvalActor(tx, ctx)`(writing = false) 조회 경로.
    Unlocked,
    Share,
    NoKeyUpdate,
    Update,
}

struct Account {
    employee_id: Option<uuid::Uuid>,
    org_id: Option<uuid::Uuid>,
    active: i32,
    role_code: String,
    data_scope: String,
    authz_version: i32,
}

/// 트랜잭션 안에서 요청 Actor의 `app_users` 행을 `lock` 수준으로 잠그고 다시 읽는다.
/// 계정이 없거나 비활성이면 `None`이다. 권한 버전과 범위 대조, 오류 문구는 모듈마다 달라 호출 측이 한다.
/// 돌려주는 Actor는 요청의 세션 정보(user_id, session_id, correlation_id)에 현재 계정 값과
/// 현재 역할 정책(`policy(role_code)`)을 넣은 것이다. 접근 범위는 TS `approvalActor`처럼 막지 않고,
/// 다섯 가지 밖의 값은 [`DataScope::Unsupported`]로 넘긴다.
pub async fn reload(
    tx: &mut Tx,
    actor: &Actor,
    lock: RowLock,
    policy: RolePolicy,
) -> Result<Option<Actor>, ApiProblem> {
    let id = actor.actor_id;
    let row = match lock {
        RowLock::Unlocked => {
            sqlx::query_as!(
                Account,
                "SELECT employee_id, org_id, active, role_code, data_scope, authz_version
                 FROM app_users WHERE id = $1",
                id
            )
            .fetch_optional(&mut **tx)
            .await
        }
        RowLock::Share => {
            sqlx::query_as!(
                Account,
                "SELECT employee_id, org_id, active, role_code, data_scope, authz_version
                 FROM app_users WHERE id = $1 FOR SHARE",
                id
            )
            .fetch_optional(&mut **tx)
            .await
        }
        RowLock::NoKeyUpdate => {
            sqlx::query_as!(
                Account,
                "SELECT employee_id, org_id, active, role_code, data_scope, authz_version
                 FROM app_users WHERE id = $1 FOR NO KEY UPDATE",
                id
            )
            .fetch_optional(&mut **tx)
            .await
        }
        RowLock::Update => {
            sqlx::query_as!(
                Account,
                "SELECT employee_id, org_id, active, role_code, data_scope, authz_version
                 FROM app_users WHERE id = $1 FOR UPDATE",
                id
            )
            .fetch_optional(&mut **tx)
            .await
        }
    }
    .map_err(|error| db_error(&error))?;
    let Some(row) = row.filter(|row| row.active != 0) else {
        return Ok(None);
    };
    let data_scope = match row.data_scope.as_str() {
        "ALL" => DataScope::All,
        "ORG" => DataScope::Org,
        "SELF" => DataScope::SelfOnly,
        "ORG_TREE" => DataScope::OrgTree,
        "CUSTOM" => DataScope::Custom,
        _ => DataScope::Unsupported,
    };
    Ok(Some(Actor {
        actor_id: actor.actor_id,
        user_id: actor.user_id.clone(),
        session_id: actor.session_id.clone(),
        permissions: policy(&row.role_code),
        role_code: row.role_code,
        data_scope,
        org_id: row.org_id,
        employee_id: row.employee_id,
        authz_version: row.authz_version,
        correlation_id: actor.correlation_id,
    }))
}

/// TS `approvalActor(tx, ctx)`(writing = false) 조회 경로. `app_users`를 잠그지 않고 다시 읽는다.
/// 계정이 없거나 비활성이거나 권한 버전이 바뀌었으면 403 "현재 업무 권한을 확인하세요.".
/// 쓰기 경로는 [`authorized_write`]가 actor 잠금과 FOR SHARE로 같은 검사를 한다.
pub async fn approval_actor(
    tx: &mut Tx,
    session: &Actor,
    policy: RolePolicy,
) -> Result<Actor, ApiProblem> {
    let reloaded = reload(tx, session, RowLock::Unlocked, policy).await?;
    verified(reloaded, session)
}

/// 재조회 결과가 요청 시점 권한 버전과 같을 때만 현재 Actor로 받는다.
fn verified(reloaded: Option<Actor>, session: &Actor) -> Result<Actor, ApiProblem> {
    reloaded
        .filter(|current| current.authz_version == session.authz_version)
        .ok_or_else(|| ApiProblem::forbidden("현재 업무 권한을 확인하세요."))
}

/// TS `has`: 요청 시점 권한(`can(ctx, p)`)과 현재 역할 정책이 모두 있어야 한다.
/// `current`는 [`reload`] 또는 [`authorized_write`]가 돌려준 재조회 Actor다.
pub fn has(session: &Actor, current: &Actor, permission: Permission) -> bool {
    session.permissions.contains(&permission) && current.permissions.contains(&permission)
}

/// TS `requireGrant`: 권한이 없으면 403 "이 작업을 수행할 권한이 없습니다.".
pub fn require_grant(
    session: &Actor,
    current: &Actor,
    permission: Permission,
) -> Result<(), ApiProblem> {
    if has(session, current, permission) {
        Ok(())
    } else {
        Err(ApiProblem::forbidden("이 작업을 수행할 권한이 없습니다."))
    }
}

/// TS `approvalWrite`. 한 트랜잭션에서
/// 1. actor 잠금 `pg_advisory_xact_lock(hashtextextended(<actorId>, 0))`(TS와 같은 소문자 하이픈 UUID 문자열),
/// 2. `app_users` FOR SHARE 재조회, 없음/비활성/권한 버전 변경은 403 "현재 업무 권한을 확인하세요.",
/// 3. `required` 권한마다 [`require_grant`](403이 404/422보다 먼저 나온다),
/// 4. `f(tx, current)` 실행 후 성공이면 커밋, 오류면 롤백한다.
///
/// 어느 단계든 실패하면 롤백 뒤 별도 연결로 실패 감사(action = `operation`, 403/404는 DENIED,
/// 그 밖은 FAILED, 대상과 변경 필드는 빈 배열)를 쓰고 원래 오류를 돌려준다.
/// 감사 쓰기가 실패하면 TS처럼 그 오류(500)를 돌려준다.
///
/// `required`는 TS 본문이 404/422 검사보다 먼저 `requireGrant`를 부를 때만 채운다. 그렇지 않으면
/// `&[]`를 넘기고 클로저 안에서 TS와 같은 순서로 [`require_grant`]를 불러 오류 순서와 상태를 TS와 맞춘다.
///
/// `f`는 `|tx, current| async move { ... (tx, result) }` 형태로 쓴다. `AsyncFnOnce(Tx, Actor)` 경계는
/// 수명 인자가 있는 `Tx` 때문에 rustc가 Future의 Send를 증명하지 못해(axum 핸들러에서 쓸 수 없음)
/// `FnOnce -> Future`로 받는다.
pub async fn authorized_write<T, F, Fut>(
    pool: &PgPool,
    actor: &Actor,
    policy: RolePolicy,
    operation: &str,
    required: &[Permission],
    f: F,
) -> Result<T, ApiProblem>
where
    F: FnOnce(Tx, Actor) -> Fut,
    Fut: Future<Output = (Tx, Result<T, ApiProblem>)>,
{
    let outcome = transaction(pool, actor, policy, required, f).await;
    if let Err(problem) = &outcome {
        let kind = if matches!(
            problem.status,
            StatusCode::FORBIDDEN | StatusCode::NOT_FOUND
        ) {
            AuditOutcome::Denied
        } else {
            AuditOutcome::Failed
        };
        audit::write_failure(pool, AuditEvent::new(actor, operation, kind)).await?;
    }
    outcome
}

async fn transaction<T, F, Fut>(
    pool: &PgPool,
    actor: &Actor,
    policy: RolePolicy,
    required: &[Permission],
    f: F,
) -> Result<T, ApiProblem>
where
    F: FnOnce(Tx, Actor) -> Fut,
    Fut: Future<Output = (Tx, Result<T, ApiProblem>)>,
{
    let mut tx = crate::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let current = match authorize(&mut tx, actor, policy, required).await {
        Ok(current) => current,
        Err(problem) => {
            rollback(tx).await;
            return Err(problem);
        }
    };
    let (tx, result) = f(tx, current).await;
    match result {
        Ok(value) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(value)
        }
        Err(problem) => {
            rollback(tx).await;
            Err(problem)
        }
    }
}

async fn authorize(
    tx: &mut Tx,
    actor: &Actor,
    policy: RolePolicy,
    required: &[Permission],
) -> Result<Actor, ApiProblem> {
    // Uuid Display는 Postgres uuid의 text 형식(소문자, 하이픈)과 같다. TS는 그 문자열을 그대로 키로 쓴다.
    lock::xact_text(tx, &actor.actor_id.to_string()).await?;
    let current = verified(reload(tx, actor, RowLock::Share, policy).await?, actor)?;
    for permission in required {
        require_grant(actor, &current, *permission)?;
    }
    Ok(current)
}

/// 원래 오류를 돌려주려고 롤백 실패는 로그만 남긴다(연결은 풀이 버린다).
async fn rollback(tx: Tx) {
    if let Err(error) = tx.rollback().await {
        tracing::error!(%error, "rollback failed");
    }
}

//! 조직 근무 달력과 국가 공휴일 반영. TS `packages/server/attendance/{calendar,national-holidays}.ts`,
//! `packages/contracts/{day-work,national-holidays}.ts`, `apps/web/app/api/attendance/calendar/{,national-holidays/}route.ts`.

mod national_holidays;
mod routes;
mod service;

use std::sync::Arc;

use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, DataScope, Permission},
    db::{Tx, db_error},
    validate::{Fields, is_iso_date},
    write::require_grant,
};
use axum::extract::FromRef;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::calendar, routes::save_calendar))
        .routes(routes!(
            routes::national_holidays,
            routes::apply_national_holidays
        ))
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("관리할 조직을 찾을 수 없습니다.")
}

/// 관리 범위(TS `access` 결과). 전사 범위가 아니면 `org_id`는 언제나 있다.
struct Scope {
    all: bool,
    org_id: Option<Uuid>,
}

impl Scope {
    /// TS `scope.orgId !== <요청 원문>`: DB 소문자 UUID 문자열과 원문의 문자열 비교.
    fn is_other(&self, raw: &str) -> bool {
        self.org_id.map(|id| id.to_string()).as_deref() != Some(raw)
    }
}

/// TS `access`: 팀 근태 권한(요청 시점과 현재 정책), 세션과 현재 계정이 모두 전사 범위이면 전체, 모두 부서
/// 범위이고 세션 부서가 현재 부서와 같으면 그 부서다. 그 밖은 403이다.
fn access(session: &Actor, current: &Actor) -> Result<Scope, ApiProblem> {
    require_grant(session, current, Permission::AttendanceTeam)?;
    if session.data_scope == DataScope::All && current.data_scope == DataScope::All {
        return Ok(Scope {
            all: true,
            org_id: current.org_id,
        });
    }
    if session.data_scope == DataScope::Org
        && current.data_scope == DataScope::Org
        && current.org_id.is_some()
        && session.org_id == current.org_id
    {
        return Ok(Scope {
            all: false,
            org_id: current.org_id,
        });
    }
    Err(ApiProblem::forbidden(
        "조직 근무 달력을 관리할 권한이 필요합니다.",
    ))
}

// 관리 범위의 조직(`organizations`의 id, name). OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서
// 주석을 쓰지 않는다.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct Org {
    id: Uuid,
    name: String,
}

/// 범위 안 조직(코드순). 전사 범위가 아니면 자기 부서 하나다.
async fn scope_orgs(tx: &mut Tx, scope: &Scope) -> Result<Vec<Org>, ApiProblem> {
    let only = if scope.all { None } else { scope.org_id };
    sqlx::query_as!(
        Org,
        "SELECT id, name FROM organizations WHERE $1::uuid IS NULL OR id = $1 ORDER BY code",
        only
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

/// 근무일 범위(TS `day`, contracts/day-work.ts:5): ISO 날짜이고 1900-01-01..=9998-12-31.
fn is_work_date(text: &str) -> bool {
    is_iso_date(text) && ("1900-01-01"..="9998-12-31").contains(&text)
}

/// `z.iso.date().refine((d) => d >= "1900-01-01" && d <= "9998-12-31")`. 형식 오류와 범위 오류는 따로 쌓인다
/// (빈 문자열은 둘 다).
fn work_date(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    let mut ok = true;
    if !is_iso_date(value) {
        f.fail(key, "Invalid ISO date");
        ok = false;
    }
    if !("1900-01-01"..="9998-12-31").contains(&value) {
        f.fail(key, "Invalid input");
        ok = false;
    }
    ok.then(|| value.to_owned())
}

/// `workCalendarMonth`: `z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)`과 `<month>-01`이 근무일인지 보는 refine.
/// 두 실패는 따로 쌓인다.
fn work_month(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    let bytes = value.as_bytes();
    let pattern = bytes.len() == 7
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && matches!(
            (bytes[5], bytes[6]),
            (b'0', b'1'..=b'9') | (b'1', b'0'..=b'2')
        );
    let mut ok = true;
    if !pattern {
        f.fail(
            key,
            r"Invalid string: must match pattern /^\d{4}-(0[1-9]|1[0-2])$/",
        );
        ok = false;
    }
    if !is_work_date(&format!("{value}-01")) {
        f.fail(key, "Invalid input");
        ok = false;
    }
    ok.then(|| value.to_owned())
}

/// 시험용 쿼리스트링 값 인코딩(영숫자 밖 바이트는 모두 `%XX`).
#[cfg(test)]
fn encode(text: &str) -> String {
    text.bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() {
                char::from(b).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect()
}

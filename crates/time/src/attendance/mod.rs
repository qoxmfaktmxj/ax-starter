//! 타각과 서울 날짜별 근태 집계. TS `packages/server/attendance/service.ts`, `packages/contracts/attendance.ts`,
//! `apps/web/app/api/attendance/{,team/}route.ts`.

mod punch;
mod routes;
mod team;

use std::sync::Arc;

use ax_kernel::{
    ApiProblem, Config,
    actor::{Actor, DataScope, Permission},
    db::{Tx, db_error},
    time::{business_date, iso_date, js_iso_string},
    validate::is_iso_date,
    write::{self, RowLock},
};
use ax_rules::attendance::{
    AttendanceState, PunchKind, Timed, day_bounds, from_unix_ms, summarize_day, unix_ms,
};
use axum::extract::FromRef;
use serde::Serialize;
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::policy;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(routes::read, routes::punch))
        .routes(routes!(routes::team))
}

fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("근태를 사용할 권한 또는 사원 연결을 확인하세요.")
}

/// 연결 사원(TS `identity`의 `person`).
pub(crate) struct Person {
    pub(crate) id: Uuid,
    pub(crate) org_id: Uuid,
    status: String,
}

/// TS `identity`: 요청 시점 권한, `app_users` 재조회(쓰기는 FOR SHARE, actor 잠금 없음), 활성, 권한 버전,
/// 현재 역할 정책, 사원과 부서 연결, 팀 조회는 전사/부서 범위, 같은 부서의 삭제되지 않은 사원(쓰기는 FOR UPDATE)
/// 순서로 본다. 어느 하나라도 아니면 403이다. 사원 행과 계정 id를 돌려준다.
pub(crate) async fn identity(
    tx: &mut Tx,
    session: &Actor,
    team: bool,
    writing: bool,
) -> Result<(Person, Uuid), ApiProblem> {
    let permission = if team {
        Permission::AttendanceTeam
    } else {
        Permission::AttendanceSelf
    };
    if !session.permissions.contains(&permission) {
        return Err(forbidden());
    }
    let lock = if writing {
        RowLock::Share
    } else {
        RowLock::Unlocked
    };
    let current = write::reload(tx, session, lock, policy)
        .await?
        .filter(|current| {
            current.authz_version == session.authz_version
                && current.permissions.contains(&permission)
        })
        .ok_or_else(forbidden)?;
    let (Some(employee_id), Some(org_id)) = (current.employee_id, current.org_id) else {
        return Err(forbidden());
    };
    if team && !matches!(current.data_scope, DataScope::All | DataScope::Org) {
        return Err(forbidden());
    }
    let person = if writing {
        sqlx::query_as!(
            Person,
            "SELECT id, org_id, status FROM employees
             WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL FOR UPDATE",
            employee_id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
    } else {
        sqlx::query_as!(
            Person,
            "SELECT id, org_id, status FROM employees
             WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
            employee_id,
            org_id
        )
        .fetch_optional(&mut **tx)
        .await
    }
    .map_err(|error| db_error(&error))?
    .ok_or_else(forbidden)?;
    Ok((person, current.actor_id))
}

/// 조회 날짜와 집계 구간(TS `period`). 시각은 Unix 밀리초다.
struct Period {
    date: String,
    start: i64,
    end: i64,
    until: i64,
    is_today: bool,
}

/// TS `period`: 날짜가 ISO 날짜가 아니거나 서울 기준 오늘보다 뒤면 422다.
fn period(day: Option<&str>, now: OffsetDateTime) -> Result<Period, ApiProblem> {
    let today = iso_date(business_date(now));
    let invalid = || ApiProblem::invalid("오늘 또는 이전 날짜를 선택하세요.");
    if day.is_some_and(|day| !is_iso_date(day) || day > today.as_str()) {
        return Err(invalid());
    }
    let date = day.map_or_else(|| today.clone(), str::to_owned);
    let (start, end) = day_bounds(&date).ok_or_else(invalid)?;
    Ok(Period {
        is_today: date == today,
        date,
        start,
        end,
        until: end.min(unix_ms(now)),
    })
}

// `Punch`(contracts/attendance.ts). `corrected`는 정정으로 만든 타각에만 있다. OpenAPI 계약에 설명이 들어가지
// 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub(crate) struct Punch {
    #[schema(format = Uuid)]
    id: String,
    kind: PunchKind,
    #[schema(format = DateTime)]
    at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    corrected: Option<bool>,
}

impl Timed for Punch {
    fn at(&self) -> &str {
        &self.at
    }
    fn kind(&self) -> PunchKind {
        self.kind
    }
}

/// `attendance_punches` 행.
struct Row {
    employee_id: Uuid,
    org_id: Uuid,
    request_id: Uuid,
    kind: String,
    at: OffsetDateTime,
    correction_id: Option<Uuid>,
}

/// TS `dto`.
fn dto(row: &Row) -> Result<Punch, ApiProblem> {
    Ok(Punch {
        id: row.request_id.to_string(),
        kind: PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal)?,
        at: js_iso_string(unix_ms(row.at)).ok_or_else(ApiProblem::internal)?,
        corrected: row.correction_id.map(|_| true),
    })
}

/// 사원 한 명의 하루 집계(TS `dailyRows` 원소).
struct Daily {
    worked_minutes: i64,
    state: AttendanceState,
    events: Vec<Punch>,
    carried_in: bool,
    previous_id: Option<String>,
}

/// TS `dailyRows`: 조회 시작 전 마지막 타각(사원별)과 구간 안 타각으로 사원마다 하루를 합산한다. `org`가 있으면
/// 다른 부서 소속 때 타각은 합산 구간만 끊고(퇴근으로 본다) 응답에는 보이지 않는다.
async fn daily_rows(
    tx: &mut Tx,
    ids: &[Uuid],
    p: &Period,
    org: Option<Uuid>,
) -> Result<Vec<Daily>, ApiProblem> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let (start, end, until) = (
        from_unix_ms(p.start),
        from_unix_ms(p.end),
        from_unix_ms(p.until),
    );
    let prior = sqlx::query_as!(
        Row,
        "SELECT DISTINCT ON (employee_id) employee_id, org_id, request_id, kind, at, correction_id
         FROM attendance_punches WHERE employee_id = ANY($1) AND at < $2
         ORDER BY employee_id, at DESC, seq DESC",
        ids,
        start
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let events = sqlx::query_as!(
        Row,
        "SELECT employee_id, org_id, request_id, kind, at, correction_id
         FROM attendance_punches
         WHERE employee_id = ANY($1) AND at >= $2 AND at < $3 AND at <= $4
         ORDER BY at, seq",
        ids,
        start,
        end,
        until
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let visible = |row: &Row| org.is_none_or(|org| row.org_id == org);
    ids.iter()
        .map(|id| {
            let before = prior.iter().find(|row| row.employee_id == *id);
            let rows: Vec<&Row> = events.iter().filter(|row| row.employee_id == *id).collect();
            let mut shown = Vec::new();
            let mut timeline = Vec::new();
            for row in &rows {
                let punch = dto(row)?;
                if visible(row) {
                    shown.push(punch.clone());
                    timeline.push(punch);
                } else {
                    timeline.push(Punch {
                        kind: PunchKind::Out,
                        ..punch
                    });
                }
            }
            let prior_kind = match before.filter(|row| visible(row)) {
                Some(row) => Some(PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal)?),
                None => None,
            };
            let summary = summarize_day(p.start, p.until, prior_kind, &timeline);
            Ok(Daily {
                worked_minutes: summary.worked_minutes,
                state: summary.state,
                events: shown,
                carried_in: summary.carried_in,
                previous_id: rows
                    .last()
                    .map(|row| row.request_id)
                    .or(before.map(|row| row.request_id))
                    .map(|id| id.to_string()),
            })
        })
        .collect()
}

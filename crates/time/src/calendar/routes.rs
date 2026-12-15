//! HTTP 경계. TS `apps/web/app/api/attendance/calendar/{,national-holidays/}route.ts`와
//! `apps/web/app/api/approval-http.ts` `workspaceRoute`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;

use super::{
    national_holidays::{self, NationalHolidayCommand, NationalHolidayPreview},
    service::{self, WorkCalendar, WorkCalendarCommand},
};

// `GET /api/attendance/calendar`: 인증 뒤 `Object.fromEntries(searchParams)`(같은 이름의 마지막 값)로 조직
// 근무 달력을 읽는다. OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/attendance/calendar", tag = "attendance",
    operation_id = "attendanceCalendar",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("orgId" = Option<String>, Query, format = Uuid),
        ("month" = Option<String>, Query, pattern = r"^\d{4}-(0[1-9]|1[0-2])$")),
    responses((status = 200, body = WorkCalendar), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn calendar(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<WorkCalendar>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/attendance/calendar`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문 422(Zod 세부),
// 쓰기. 성공 본문은 저장한 달력 항목의 `{ id, rowVersion }`이다.
#[utoipa::path(post, path = "/api/attendance/calendar", tag = "attendance",
    operation_id = "attendanceSaveCalendar",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = WorkCalendarCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn save_calendar(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = WorkCalendarCommand::parse(&body)?;
    service::save(&pool, &actor, input).await.map(Json)
}

// `GET /api/attendance/calendar/national-holidays`: 국가 공휴일 반영 미리보기.
#[utoipa::path(get, path = "/api/attendance/calendar/national-holidays", tag = "attendance",
    operation_id = "attendanceNationalHolidays",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("year" = String, Query),
        ("orgId" = Option<String>, Query, format = Uuid)),
    responses((status = 200, body = NationalHolidayPreview), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn national_holidays(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<NationalHolidayPreview>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    national_holidays::preview(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

// `POST /api/attendance/calendar/national-holidays`. 성공 본문은 `{ id, datasetVersion, counts, markIds }`다.
#[utoipa::path(post, path = "/api/attendance/calendar/national-holidays", tag = "attendance",
    operation_id = "attendanceApplyNationalHolidays",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = NationalHolidayCommand,
    responses((status = 200, body = Value), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem),
        (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn apply_national_holidays(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = NationalHolidayCommand::parse(&body)?;
    national_holidays::apply(&pool, &actor, input)
        .await
        .map(Json)
}

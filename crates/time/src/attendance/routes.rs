//! HTTP 경계. TS `apps/web/app/api/attendance/{,team/}route.ts`와 `apps/web/app/api/approval-http.ts`
//! `workspaceRoute`.

use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{RawQuery, Request, State},
    http::HeaderMap,
};
use sqlx::PgPool;

use super::{
    Punch,
    punch::{self, MyAttendance, PunchCommand},
    team::{self, TeamAttendance},
};

// `GET /api/attendance`: 인증 뒤 `searchParams.get("date")`(같은 이름의 첫 값)로 내 하루 근태를 읽는다.
// OpenAPI 계약에 설명이 들어가지 않도록 핸들러에는 문서 주석을 쓰지 않는다.
#[utoipa::path(get, path = "/api/attendance", tag = "attendance", operation_id = "attendanceRead",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("date" = Option<String>, Query, format = Date)),
    responses((status = 200, body = MyAttendance), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn read(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<MyAttendance>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let day = http::search_param(query.as_deref(), "date");
    punch::read(&pool, &actor, day.as_deref()).await.map(Json)
}

// `POST /api/attendance`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기, 본문 422(세부 없음), 타각.
#[utoipa::path(post, path = "/api/attendance", tag = "attendance", operation_id = "attendancePunch",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = PunchCommand,
    responses((status = 200, body = Punch), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn punch(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Punch>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let input = PunchCommand::parse(&body)?;
    punch::record(&pool, &actor, input).await.map(Json)
}

// `GET /api/attendance/team`: `date`와 `page`는 같은 이름의 첫 값이다.
#[utoipa::path(get, path = "/api/attendance/team", tag = "attendance", operation_id = "attendanceTeam",
    security(("webSession" = []), ("desktopSession" = [])),
    params(
        ("date" = Option<String>, Query, format = Date),
        ("page" = Option<String>, Query)),
    responses((status = 200, body = TeamAttendance), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(super) async fn team(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<TeamAttendance>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let day = http::search_param(query.as_deref(), "date");
    let page = http::search_param(query.as_deref(), "page");
    team::read(&pool, &actor, day.as_deref(), page.as_deref())
        .await
        .map(Json)
}

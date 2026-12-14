//! HTTP 경계. TS `apps/web/app/api/home/route.ts`, `home/mode/route.ts`, `my-profile/route.ts`,
//! `my-profile/view/route.ts`(`approval-http.ts` `workspaceRoute("GET", ...)`).

use std::sync::Arc;

use ax_auth::{
    accounts::{self, HomeMode},
    context,
};
use ax_kernel::{
    ApiProblem, Config, http,
    validate::{Fields, expect_object},
};
use ax_org::organization::{self, OrganizationSelf, OverviewView};
use axum::{
    Json,
    extract::{Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;

use super::service::{self, MyProfile, WorkspaceHome};

// `{ mode }`. PUT 본문(TS `homeModeUpdate`, strictObject)과 두 응답이 같은 모양이다. OpenAPI 계약에 설명이
// 들어가지 않도록 스키마 타입과 핸들러에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[schema(as = HomeModeBody)]
pub(super) struct ModeBody {
    mode: HomeMode,
}

#[derive(Serialize, ToSchema)]
#[schema(as = MyProfileSelf)]
pub(super) struct SelfBody {
    #[serde(rename = "self")]
    own: OrganizationSelf,
}

// `homeModeUpdate.parse(input)`(home/service.ts:36): z.strictObject({ mode: z.enum(homeModes) }).
fn parse_mode(body: &Value) -> Result<HomeMode, ApiProblem> {
    let mut fields = Fields::new(expect_object(body)?);
    let mode = fields.one_of("mode", &HomeMode::NAMES);
    fields.strict(&["mode"]);
    fields.finish(|| mode.and_then(HomeMode::from_name))
}

// `GET /api/home`: 인증 뒤 `workspaceHome(ctx, true)`.
#[utoipa::path(get, path = "/api/home", tag = "home", operation_id = "homeWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = WorkspaceHome), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<WorkspaceHome>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace_home(&pool, &actor, true).await.map(Json)
}

// `GET /api/home/system`: HR, ERP 시스템 홈(`?system=`). 인증 뒤 `workspaceHome(ctx, false)`, 결재 목록을 부르지 않는다.
#[utoipa::path(get, path = "/api/home/system", tag = "home", operation_id = "homeSystemWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = WorkspaceHome), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn system_workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<WorkspaceHome>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::workspace_home(&pool, &actor, false)
        .await
        .map(Json)
}

// `GET /api/home/mode`.
#[utoipa::path(get, path = "/api/home/mode", tag = "home", operation_id = "homeMode",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = ModeBody), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn mode(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<ModeBody>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let mode = accounts::home_mode(&pool, &actor).await?;
    Ok(Json(ModeBody { mode }))
}

// `PUT /api/home/mode`. TS 순서: 요청 출처 403, JSON 요청 422, 인증, 본문 읽기(깨진 JSON은 null),
// Zod 422, 갱신(현재 계정이 아니면 403).
#[utoipa::path(put, path = "/api/home/mode", tag = "home", operation_id = "updateHomeMode",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = ModeBody,
    responses((status = 200, body = ModeBody), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn update_mode(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<ModeBody>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, &config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(&pool, headers, &config).await?;
    let body = http::read_json_or_null(request).await?;
    let mode = accounts::set_home_mode(&pool, &actor, parse_mode(&body)?).await?;
    Ok(Json(ModeBody { mode }))
}

// `GET /api/my-profile`: 인증 뒤 본인 조직 개요(`getOrganizationOverview(ctx, "self")`)의 self.
#[utoipa::path(get, path = "/api/my-profile", tag = "home", operation_id = "myProfileSelf",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = SelfBody), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn my_profile(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<SelfBody>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let overview = organization::overview(&pool, &actor, OverviewView::SelfOnly).await?;
    Ok(Json(SelfBody { own: overview.own }))
}

// `GET /api/my-profile/view`: 내 정보 화면 데이터(`myProfile`).
#[utoipa::path(get, path = "/api/my-profile/view", tag = "home", operation_id = "myProfileView",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = MyProfile), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
pub(super) async fn my_profile_view(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<MyProfile>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    service::my_profile(&pool, &actor).await.map(Json)
}

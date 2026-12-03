use crate::Platform;
use axum::{
    Json,
    extract::{RawQuery, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Access {
    actor_id: Uuid,
    authz_version: i32,
    role_code: String,
    data_scope: String,
    org_id: Option<Uuid>,
    page: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ApiProblem {
    code: String,
    message: String,
    correlation_id: Uuid,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    issues: Option<Vec<Value>>,
}

fn problem(status: StatusCode, code: &str, message: &str) -> Response {
    (
        status,
        Json(ApiProblem {
            code: code.into(),
            message: message.into(),
            correlation_id: Uuid::new_v4(),
            details: None,
            issues: None,
        }),
    )
        .into_response()
}

fn unavailable() -> Response {
    problem(
        StatusCode::SERVICE_UNAVAILABLE,
        "UNAVAILABLE",
        "조회 서비스를 사용할 수 없습니다.",
    )
}

async fn authorize(
    state: &Platform,
    headers: &HeaderMap,
    query: Option<&str>,
) -> Result<Access, Response> {
    let mut url = state.authorizer.clone();
    url.set_query(query);
    let mut request = state.client.get(url);
    for name in [header::AUTHORIZATION, header::COOKIE] {
        if let Some(value) = headers.get(&name) {
            request = request.header(name, value);
        }
    }
    let response = request.send().await.map_err(|_| unavailable())?;
    let status = response.status();
    if status == StatusCode::OK {
        return response.json().await.map_err(|_| unavailable());
    }
    if matches!(status.as_u16(), 401 | 403 | 422 | 500) {
        let body = response.json::<Value>().await.map_err(|_| unavailable())?;
        return Err((status, Json(body)).into_response());
    }
    Err(unavailable())
}

#[derive(sqlx::FromRow, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    id: Uuid,
    received_at: String,
    organization: String,
    number: String,
    code: String,
    name: String,
    unit: String,
    quantity: i32,
    location: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct Register {
    rows: Vec<Receipt>,
    has_next: bool,
}

#[utoipa::path(get, path = "/api/purchase-receipts",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page" = Option<i32>, Query, minimum = 1, maximum = 100000)),
    responses((status = 200, body = Register), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem), (status = 503, body = ApiProblem)))]
pub async fn list(
    State(state): State<Platform>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let access = match authorize(&state, &headers, query.as_deref()).await {
        Ok(access) => access,
        Err(response) => return response,
    };
    match read(&state.db, access).await {
        Ok(Some(register)) => Json(register).into_response(),
        Ok(None) => problem(
            StatusCode::FORBIDDEN,
            "FORBIDDEN",
            "현재 업무 권한을 확인하세요.",
        ),
        Err(_) => unavailable(),
    }
}

async fn read(db: &sqlx::PgPool, access: Access) -> Result<Option<Register>, sqlx::Error> {
    let scope = match (access.data_scope.as_str(), access.org_id) {
        ("ALL", _) => None,
        ("ORG", Some(id)) => Some(id),
        _ => return Ok(None),
    };
    if !(1..=100000).contains(&access.page) {
        return Ok(None);
    }
    let mut tx = db.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await?;
    let current = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM app_users WHERE id = $1 AND active <> 0
           AND authz_version = $2 AND role_code = $3 AND data_scope = $4 AND org_id IS NOT DISTINCT FROM $5)"
    ).bind(access.actor_id).bind(access.authz_version).bind(access.role_code)
        .bind(access.data_scope).bind(access.org_id).fetch_one(&mut *tx).await?;
    if !current {
        return Ok(None);
    }
    let mut rows = sqlx::query_as::<_, Receipt>(include_str!("receipts.sql"))
        .bind(scope)
        .bind(i64::from(access.page - 1) * 20)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    let has_next = rows.len() > 20;
    rows.truncate(20);
    Ok(Some(Register { rows, has_next }))
}

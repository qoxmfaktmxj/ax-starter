use super::{PayrollPayout, WORKBOOK_TYPE, service};
use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
use axum::{
    Json,
    extract::{FromRef, RawQuery, State},
    http::{HeaderMap, HeaderValue, header},
    response::{IntoResponse, Response},
};
use sqlx::PgPool;
use std::sync::Arc;
use utoipa_axum::{router::OpenApiRouter, routes};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(get))
        .routes(routes!(content))
}

#[utoipa::path(get,path="/api/payroll/payout",tag="payroll",operation_id="payrollPayout",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = String, Query, format = Uuid),("month" = String, Query),("page" = Option<i32>, Query, minimum = 1, maximum=1000)),
    responses((status=200,body=PayrollPayout),(status=401,body=ApiProblem),(status=403,body=ApiProblem),
        (status=404,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<PayrollPayout>, ApiProblem> {
    let session = context::resolve(&pool, &headers, &config).await?;
    service::read(&pool, &session, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(get,path="/api/payroll/payout/content",tag="payroll",operation_id="payrollPayoutDownload",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("orgId" = String, Query, format = Uuid),("month" = String, Query),("version" = String, Query)),
    responses((status=200,content_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",body=Vec<u8>),
        (status=401,body=ApiProblem),(status=403,body=ApiProblem),(status=404,body=ApiProblem),
        (status=409,body=ApiProblem),(status=422,body=ApiProblem),(status=500,body=ApiProblem)))]
async fn content(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Response, ApiProblem> {
    let session = context::resolve(&pool, &headers, &config).await?;
    let (month, bytes) = service::download(&pool, &session, query.as_deref()).await?;
    let disposition = HeaderValue::from_str(&format!(
        "attachment; filename=\"payroll-reconciliation-{month}.xlsx\""
    ))
    .map_err(|_| ApiProblem::internal())?;
    Ok((
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static(WORKBOOK_TYPE),
            ),
            (header::CONTENT_DISPOSITION, disposition),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
        ],
        bytes,
    )
        .into_response())
}

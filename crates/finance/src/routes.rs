use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config, http};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::Value;
use sqlx::PgPool;
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::{
    accounts::FinanceAccount,
    authorize::{self, Operation},
    dto::{
        FinanceAccountSave, FinanceClosePeriod, FinanceJournalPost, FinanceJournalSave,
        FinanceReviewPeriod,
    },
    journal::{self, FinanceJournal, FinanceWorkspace},
    periods::{self, FinancePeriod, FinancePeriodResult},
    reports::{self, FinanceReports},
};

pub fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(workspace))
        .routes(routes!(save_account))
        .routes(routes!(save_journal))
        .routes(routes!(post_journal))
        .routes(routes!(reports_view))
        .routes(routes!(period, review))
        .routes(routes!(close))
        .merge(crate::ledger_routes::router())
        .merge(crate::assets::router())
        .merge(crate::valuation::router())
}

pub(crate) async fn change(
    pool: &PgPool,
    config: &Config,
    request: Request,
    op: Operation,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    let body = http::read_json_or_null(request).await?;
    authorize::change(pool, &actor, op, &body).await.map(Json)
}

#[utoipa::path(get,path="/api/finance",tag="finance",operation_id="financeWorkspace",
    security(("webSession"=[]),("desktopSession"=[])),
    params(("page"=Option<i64>,Query,minimum=1,maximum=10000)),
    responses((status=200,body=FinanceWorkspace), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn workspace(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    journal::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(get,path="/api/finance/reports",tag="finance",operation_id="financeReports",
    security(("webSession"=[]),("desktopSession"=[])),
    params(("from"=String,Query,format=Date),("to"=String,Query,format=Date),
        ("accountId"=Option<String>,Query,format=Uuid),("page"=Option<i64>,Query,minimum=1,maximum=10000)),
    responses((status=200,body=FinanceReports), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn reports_view(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceReports>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    reports::reports(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(get,path="/api/finance/periods",tag="finance",operation_id="financeReadPeriod",
    security(("webSession"=[]),("desktopSession"=[])),
    params(("month"=String,Query,pattern="^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$")),
    responses((status=200,body=FinancePeriod), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn period(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinancePeriod>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    periods::read(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post,path="/api/finance/accounts",tag="finance",operation_id="financeSaveAccount",
    security(("webSession"=[]),("desktopSession"=[])),
    request_body=FinanceAccountSave,
    responses((status=200,body=FinanceAccount), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=409,body=ApiProblem), (status=413,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn save_account(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Account).await
}

#[utoipa::path(post,path="/api/finance/journals",tag="finance",operation_id="financeSaveJournal",
    security(("webSession"=[]),("desktopSession"=[])),
    request_body=FinanceJournalSave,
    responses((status=200,body=FinanceJournal), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=404,body=ApiProblem), (status=409,body=ApiProblem), (status=413,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn save_journal(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Save).await
}

#[utoipa::path(post,path="/api/finance/post",tag="finance",operation_id="financePostJournal",
    security(("webSession"=[]),("desktopSession"=[])),
    request_body=FinanceJournalPost,
    responses((status=200,body=FinanceJournal), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=404,body=ApiProblem), (status=409,body=ApiProblem), (status=413,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn post_journal(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Post).await
}

#[utoipa::path(post,path="/api/finance/periods",tag="finance",operation_id="financeReviewPeriod",
    security(("webSession"=[]),("desktopSession"=[])),
    request_body=FinanceReviewPeriod,
    responses((status=200,body=FinancePeriodResult), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=409,body=ApiProblem), (status=413,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn review(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Review).await
}

#[utoipa::path(post,path="/api/finance/periods/close",tag="finance",operation_id="financeClosePeriod",
    security(("webSession"=[]),("desktopSession"=[])),
    request_body=FinanceClosePeriod,
    responses((status=200,body=FinancePeriodResult), (status=401,body=ApiProblem), (status=403,body=ApiProblem),
        (status=409,body=ApiProblem), (status=413,body=ApiProblem),
        (status=422,body=ApiProblem), (status=500,body=ApiProblem)))]
async fn close(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Close).await
}

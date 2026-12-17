use std::sync::Arc;

use ax_auth::context;
use ax_kernel::{ApiProblem, Config};
use axum::{
    Json,
    extract::{FromRef, RawQuery, Request, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::{
    authorize::Operation,
    bank::{self, FinanceBankCandidates, FinanceBankWorkspace},
    credits::{self, FinanceCreditWorkspace},
    ledger_command::{
        FinanceAllocateCredit, FinanceBankMatch, FinanceBankSave, FinanceIssueCredit,
        FinancePurchaseInvoice, FinanceRefundCredit, FinanceSettle, LedgerOp,
    },
    open_items::{self, FinanceOpenItems},
    routes::change,
    settlements::{self, FinanceReceipts, FinanceSettlement},
};

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(bank_view, register))
        .routes(routes!(candidates, match_bank))
        .routes(routes!(credit_view, issue))
        .routes(routes!(allocate))
        .routes(routes!(refund))
        .routes(routes!(open_items_view))
        .routes(routes!(receipts))
        .routes(routes!(invoice))
        .routes(routes!(history, settle))
}

#[derive(Serialize, ToSchema)]
struct FinanceItemResult {
    id: Uuid,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct FinanceMatchResult {
    id: Uuid,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
struct FinanceJournalResult {
    id: Uuid,
    number: String,
}

#[derive(Serialize, ToSchema)]
struct FinanceInvoiceResult {
    id: Uuid,
    number: String,
    amount: String,
}

#[utoipa::path(get, path = "/api/finance/bank", tag = "finance", operation_id = "financeBankWorkspace",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("accountId" = String, Query, format = Uuid), ("from" = String, Query, format = Date), ("to" = String, Query, format = Date), ("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = FinanceBankWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn bank_view(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceBankWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    bank::workspace(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/finance/bank", tag = "finance", operation_id = "financeRegisterBankTransaction",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceBankSave,
    responses((status = 200, body = FinanceItemResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn register(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(
        &pool,
        &config,
        request,
        Operation::Ledger(LedgerOp::Register),
    )
    .await
}

#[utoipa::path(get, path = "/api/finance/bank/match", tag = "finance", operation_id = "financeBankCandidates",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Query, format = Uuid), ("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = FinanceBankCandidates), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn candidates(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceBankCandidates>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    bank::candidates(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/finance/bank/match", tag = "finance", operation_id = "financeMatchBankTransaction",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceBankMatch,
    responses((status = 200, body = FinanceMatchResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn match_bank(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Ledger(LedgerOp::Match)).await
}

#[utoipa::path(get, path = "/api/finance/credits", tag = "finance", operation_id = "financeCredits",
    security(("webSession" = []), ("desktopSession" = [])),
    responses((status = 200, body = FinanceCreditWorkspace), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn credit_view(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
) -> Result<Json<FinanceCreditWorkspace>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    credits::workspace(&pool, &actor).await.map(Json)
}

#[utoipa::path(post, path = "/api/finance/credits", tag = "finance", operation_id = "financeIssueCredit",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceIssueCredit,
    responses((status = 200, body = FinanceInvoiceResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn issue(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Ledger(LedgerOp::Issue)).await
}

#[utoipa::path(post, path = "/api/finance/credits/allocate", tag = "finance", operation_id = "financeAllocateCredit",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceAllocateCredit,
    responses((status = 200, body = FinanceItemResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn allocate(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(
        &pool,
        &config,
        request,
        Operation::Ledger(LedgerOp::Allocate),
    )
    .await
}

#[utoipa::path(post, path = "/api/finance/credits/refund", tag = "finance", operation_id = "financeRefundCredit",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceRefundCredit,
    responses((status = 200, body = FinanceJournalResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn refund(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Ledger(LedgerOp::Refund)).await
}

#[utoipa::path(get, path = "/api/finance/open-items", tag = "finance", operation_id = "financeOpenItems",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("side" = Option<String>, Query, pattern = "^(AR|AP)$"), ("page" = Option<i64>, Query, minimum = 1, maximum = 10000), ("openOnly" = Option<bool>, Query)),
    responses((status = 200, body = FinanceOpenItems), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn open_items_view(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceOpenItems>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    open_items::list(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/finance/receipts", tag = "finance", operation_id = "financeBillableReceipts",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page" = Option<i64>, Query, minimum = 1, maximum = 10000)),
    responses((status = 200, body = FinanceReceipts), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn receipts(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<FinanceReceipts>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    settlements::receipts(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/finance/purchase-invoices", tag = "finance", operation_id = "financePurchaseInvoice",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinancePurchaseInvoice,
    responses((status = 200, body = FinanceInvoiceResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn invoice(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(
        &pool,
        &config,
        request,
        Operation::Ledger(LedgerOp::Invoice),
    )
    .await
}

#[utoipa::path(get, path = "/api/finance/settlements", tag = "finance", operation_id = "financeSettlementHistory",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Query, format = Uuid)),
    responses((status = 200, body = [FinanceSettlement]), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn history(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<Vec<FinanceSettlement>>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    settlements::history(&pool, &actor, query.as_deref())
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/finance/settlements", tag = "finance", operation_id = "financeSettleItem",
    security(("webSession" = []), ("desktopSession" = [])),
    request_body = FinanceSettle,
    responses((status = 200, body = FinanceJournalResult), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 404, body = ApiProblem), (status = 409, body = ApiProblem),
        (status = 413, body = ApiProblem), (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn settle(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, request, Operation::Ledger(LedgerOp::Settle)).await
}

use ax_auth::context;
use ax_kernel::{
    ApiProblem, Config, http,
    validate::{Fields, is_uuid, js_number, parse_id, validation_problem},
};
use axum::{
    Json,
    extract::{FromRef, Path, RawQuery, Request, State},
    http::HeaderMap,
};
use serde_json::{Map, Value};
use sqlx::PgPool;
use std::sync::Arc;
use utoipa_axum::{router::OpenApiRouter, routes};

use super::{
    ApprovalBox, ApprovalPage, ApprovalPageSize, ApprovalResult,
    detail::{self, ApprovalDetail},
    list,
    read::not_found,
    transition::{self, ApprovalDecisionCommand, ApprovalWithdrawCommand, Command},
};
use crate::ports::ApprovalSnapshotPort;

pub(crate) fn router<S>() -> OpenApiRouter<S>
where
    S: Clone + Send + Sync + 'static,
    PgPool: FromRef<S>,
    Arc<Config>: FromRef<S>,
    Arc<dyn ApprovalSnapshotPort>: FromRef<S>,
{
    OpenApiRouter::new()
        .routes(routes!(mailbox))
        .routes(routes!(get))
        .routes(routes!(decision))
        .routes(routes!(withdraw))
}

fn query_params(query: Option<&str>) -> Result<(ApprovalBox, u32), ApiProblem> {
    let mailbox = match http::search_param(query, "box").as_deref() {
        None | Some("pending") => ApprovalBox::Pending,
        Some("mine") => ApprovalBox::Mine,
        Some("processed") => ApprovalBox::Processed,
        Some(_) => {
            return Err(validation_problem([(
                vec![],
                r#"Invalid option: expected one of "mine"|"pending"|"processed""#.to_owned(),
            )]));
        }
    };
    let Some(raw) = http::search_param(query, "page") else {
        return Ok((mailbox, 1));
    };
    // TS는 page 자체를 parse하므로 모든 오류 경로가 빈 배열이다.
    let object = Map::new();
    let mut f = Fields::new(&object);
    let page = f.checked_positive("page", js_number(&raw), Some(1_000_000.0));
    f.finish(|| Some((mailbox, u32::try_from(page?).ok()?)))
        .map_err(|problem| {
            let Some(issues) = problem.issues.as_deref() else {
                return problem;
            };
            validation_problem(
                issues
                    .iter()
                    .filter_map(|i| Some((vec![], i["message"].as_str()?.to_owned()))),
            )
        })
}

#[utoipa::path(get, path = "/api/approvals", tag = "approvals", operation_id = "approvalsList",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("box" = Option<String>, Query, pattern = "^(mine|pending|processed)$"),
        ("page" = Option<u32>, Query, minimum = 1, maximum = 1000000)),
    responses((status = 200, body = ApprovalPage), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn mailbox(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<ApprovalPage>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let (mailbox, page) = query_params(query.as_deref())?;
    list(&pool, &actor, mailbox, page, ApprovalPageSize::Twenty)
        .await
        .map(Json)
}

#[utoipa::path(get, path = "/api/approvals/{id}", tag = "approvals", operation_id = "approvalDetail",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)),
    responses((status = 200, body = ApprovalDetail), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn get(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    State(snapshots): State<Arc<dyn ApprovalSnapshotPort>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<ApprovalDetail>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    if !is_uuid(&id) {
        return Err(not_found());
    }
    detail::detail(&pool, &actor, parse_id(&id)?, snapshots.as_ref())
        .await
        .map(Json)
}

async fn change(
    pool: &PgPool,
    config: &Config,
    id: &str,
    request: Request,
    deciding: bool,
) -> Result<Json<Value>, ApiProblem> {
    let headers = request.headers();
    http::assert_same_origin(headers, config)?;
    http::assert_json(headers)?;
    let actor = context::resolve(pool, headers, config).await?;
    if !is_uuid(id) {
        return Err(not_found());
    }
    let body = http::read_json_or_null(request).await?;
    transition::transition(
        pool,
        &actor,
        id,
        parse_id(id)?,
        Command::parse(&body, deciding)?,
    )
    .await
    .map(Json)
}

#[utoipa::path(post, path = "/api/approvals/{id}/decision", tag = "approvals", operation_id = "approvalDecision",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)), request_body = ApprovalDecisionCommand,
    responses((status = 200, body = ApprovalResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn decision(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, &id, request, true).await
}

#[utoipa::path(post, path = "/api/approvals/{id}/withdraw", tag = "approvals", operation_id = "approvalWithdraw",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("id" = String, Path, format = Uuid)), request_body = ApprovalWithdrawCommand,
    responses((status = 200, body = ApprovalResult), (status = 401, body = ApiProblem), (status = 403, body = ApiProblem),
        (status = 404, body = ApiProblem), (status = 409, body = ApiProblem), (status = 413, body = ApiProblem),
        (status = 422, body = ApiProblem), (status = 500, body = ApiProblem)))]
async fn withdraw(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    Path(id): Path<String>,
    request: Request,
) -> Result<Json<Value>, ApiProblem> {
    change(&pool, &config, &id, request, false).await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use serde_json::json;
    #[test]
    fn query_uses_first_value_and_reports_root_errors() {
        assert_eq!(query_params(None).unwrap(), (ApprovalBox::Pending, 1));
        assert_eq!(
            query_params(Some("box=mine&box=pending&page=0x10&page=0")).unwrap(),
            (ApprovalBox::Mine, 16)
        );
        let invalid = query_params(Some("box=bad&page=0")).unwrap_err();
        assert_eq!(invalid.issues.as_deref().unwrap().len(), 1);
        let invalid = query_params(Some("page=1000001")).unwrap_err();
        assert_eq!(
            invalid.details.as_deref().unwrap(),
            &json!({"formErrors":["Too big: expected number to be <=1000000"],"fieldErrors":{}})
        );
        assert_eq!(invalid.issues.as_deref().unwrap()[0]["path"], json!([]));
    }
}

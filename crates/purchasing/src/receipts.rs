//! 입고 장부와 발주 목록은 같은 페이지 계약을 사용한다.
use crate::order_scope;
use ax_auth::{context, policy::permissions_for_role};
use ax_kernel::{
    ApiProblem, Config,
    actor::Permission,
    db::{self, db_error},
    http::search_param,
    validate::{Fields, js_number, validation_problem},
    write,
};
use axum::{
    Json,
    extract::{RawQuery, State},
    http::HeaderMap,
};
use serde::Serialize;
use serde_json::Map;
use sqlx::PgPool;
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Serialize, ToSchema)]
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

#[utoipa::path(get, path = "/api/purchase-receipts", tag = "receipts", operation_id = "list",
    security(("webSession" = []), ("desktopSession" = [])),
    params(("page" = Option<i32>, Query, minimum = 1, maximum = 100000)),
    responses((status = 200, body = Register), (status = 401, body = ApiProblem),
        (status = 403, body = ApiProblem), (status = 422, body = ApiProblem),
        (status = 500, body = ApiProblem)))]
pub(crate) async fn list(
    State(pool): State<PgPool>,
    State(config): State<Arc<Config>>,
    headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Json<Register>, ApiProblem> {
    let actor = context::resolve(&pool, &headers, &config).await?;
    let page = receipt_page(query.as_deref())?;
    let mut tx = db::begin(&pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let current = write::approval_actor(&mut tx, &actor, permissions_for_role).await?;
    write::require_grant(&actor, &current, Permission::PurchaseOrderCreate)?;
    let scope = order_scope(&current)?;
    let mut rows = sqlx::query_file_as!(
        Receipt,
        "src/sql/receipts.sql",
        scope,
        i64::from(page - 1) * 20
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    let has_next = rows.len() > 20;
    rows.truncate(20);
    Ok(Json(Register { rows, has_next }))
}

pub fn receipt_page(query: Option<&str>) -> Result<u32, ApiProblem> {
    let Some(raw) = search_param(query, "page") else {
        return Ok(1);
    };
    let obj = Map::new();
    let mut f = Fields::new(&obj);
    let value = f.checked_positive("page", js_number(&raw), Some(100_000.));
    f.finish(|| u32::try_from(value?).ok()).map_err(|e| {
        let Some(issues) = e.issues.as_deref() else {
            return e;
        };
        validation_problem(
            issues
                .iter()
                .filter_map(|i| Some((vec![], i["message"].as_str()?.to_owned()))),
        )
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use super::receipt_page as page;

    /// Node 24, Zod 4.6.6에서 `receiptPage`로 잰 결과.
    #[test]
    fn page_matches_zod() {
        let ok: &[(&str, u32)] = &[
            ("", 1),
            ("other=3", 1),
            ("page=2", 2),
            ("page=+2", 2),
            ("page=%E2%80%892", 2),
            ("page=0x10", 16),
            ("page=0b11", 3),
            ("page=0o17", 15),
            ("page=1e3", 1000),
            ("page=1E3", 1000),
            ("page=.5e1", 5),
            ("page=%2B.5e1", 5),
            ("page=5.", 5),
            ("page=1.0", 1),
            ("page=00012", 12),
            ("page=2&page=x", 2),
            ("page=%C2%A02%0A", 2),
            ("page=%E2%80%A82%EF%BB%BF", 2),
            ("page=100000", 100_000),
        ];
        for (query, expected) in ok {
            assert_eq!(page(Some(query)).unwrap(), *expected, "{query}");
        }
        let nan = "Invalid input: expected number, received NaN";
        let small = "Too small: expected number to be >0";
        let big = "Too big: expected number to be <=100000";
        let int = "Invalid input: expected int, received number";
        let failed: &[(&str, &[&str])] = &[
            ("page=", &[small]),
            ("page=%20", &[small]),
            ("page=0", &[small]),
            ("page=-0", &[small]),
            ("page=-1", &[small]),
            ("page=1e-400", &[small]),
            ("page=100001", &[big]),
            ("page=abc", &[nan]),
            ("page=1_0", &[nan]),
            ("page=-0x10", &[nan]),
            ("page=%2B0x10", &[nan]),
            ("page=0x", &[nan]),
            ("page=1e", &[nan]),
            ("page=e1", &[nan]),
            ("page=.", &[nan]),
            ("page=%E1%A0%8E2", &[nan]),
            ("page=2.5", &[int]),
            ("page=-1.5", &[int]),
            ("page=-.5", &[int]),
            (
                "page=Infinity",
                &["Invalid input: expected number, received Infinity"],
            ),
            (
                "page=1e400",
                &["Invalid input: expected number, received Infinity"],
            ),
            (
                "page=-Infinity",
                &["Invalid input: expected number, received -Infinity"],
            ),
            (
                "page=1e20",
                &["Too big: expected int to be <=9007199254740991", big],
            ),
            (
                "page=9007199254740993",
                &["Too big: expected int to be <=9007199254740991", big],
            ),
            (
                "page=-1e20",
                &["Too small: expected int to be >=-9007199254740991", small],
            ),
        ];
        for (query, messages) in failed {
            let problem = page(Some(query)).unwrap_err();
            assert_eq!(problem.status.as_u16(), 422, "{query}");
            assert_eq!(problem.message, "입력값을 확인하세요", "{query}");
            let body = serde_json::to_value(&problem).unwrap();
            assert_eq!(
                body["details"]["formErrors"],
                serde_json::json!(messages),
                "{query}"
            );
            assert_eq!(
                body["details"]["fieldErrors"],
                serde_json::json!({}),
                "{query}"
            );
            let issues: Vec<_> = messages
                .iter()
                .map(|message| serde_json::json!({ "path": [], "message": message }))
                .collect();
            assert_eq!(body["issues"], serde_json::json!(issues), "{query}");
        }
    }
}

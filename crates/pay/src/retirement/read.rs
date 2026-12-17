use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    rules::like_contains,
    time::{db_today, js_iso_string},
    validate::parse_id,
    write::RowLock,
};
use ax_rules::attendance::unix_ms;
use serde::Serialize;
use sqlx::{PgPool, types::Json};
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    dto::{Query, RetirementCheck, RetirementItem},
    service::{authorize, missing},
};

const PAGE_SIZE: i64 = 25;
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct RetirementOverview {
    #[schema(format=Date)]
    today: String,
    items: Vec<RetirementItem>,
    employees: Vec<RetirementEmployee>,
    cases: Vec<RetirementSummary>,
    #[schema(required)]
    selected: Option<RetirementEntry>,
    has_next_page: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct RetirementEmployee {
    id: Uuid,
    name: String,
    employee_no: String,
    org_name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct RetirementSummary {
    id: Uuid,
    employee_no: String,
    employee_name: String,
    org_name: String,
    #[schema(format=Date)]
    date: String,
    #[schema(pattern = "^(DRAFT|CONFIRMED|CANCELLED)$")]
    status: String,
    row_version: i32,
    #[schema(required,format=DateTime)]
    confirmed_at: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct RetirementEntry {
    #[serde(flatten)]
    summary: RetirementSummary,
    reason: String,
    items: Vec<RetirementCheck>,
}

struct SummaryRow {
    id: Uuid,
    employee_no: String,
    employee_name: String,
    org_name: String,
    date: String,
    status: String,
    row_version: i32,
    confirmed_at: Option<OffsetDateTime>,
}

impl SummaryRow {
    fn view(self) -> Result<RetirementSummary, ApiProblem> {
        Ok(RetirementSummary {
            id: self.id,
            employee_no: self.employee_no,
            employee_name: self.employee_name,
            org_name: self.org_name,
            date: self.date,
            status: self.status,
            row_version: self.row_version,
            confirmed_at: self
                .confirmed_at
                .map(|t| js_iso_string(unix_ms(t)).ok_or_else(ApiProblem::internal))
                .transpose()?,
        })
    }
}

pub(super) async fn items(tx: &mut Tx) -> Result<Vec<RetirementItem>, ApiProblem> {
    sqlx::query_as!(
        RetirementItem,
        "SELECT id,code,title,required FROM retirement_items ORDER BY code"
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|e| db_error(&e))
}

pub(super) async fn overview(
    pool: &PgPool,
    session: &Actor,
    query: Query,
) -> Result<RetirementOverview, ApiProblem> {
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    authorize(&mut tx, session, RowLock::Unlocked).await?;
    let items = items(&mut tx).await?;
    let employees = if query.employee.is_empty() {
        vec![]
    } else {
        sqlx::query_as!(
            RetirementEmployee,
            "SELECT e.id,e.name,e.employee_no,o.name AS org_name FROM employees e JOIN organizations o ON o.id=e.org_id
             WHERE e.deleted_at IS NULL AND e.status<>'RETIRED' AND (e.employee_no ILIKE $1 OR e.name ILIKE $1)
             ORDER BY e.employee_no LIMIT 50",
            like_contains(&query.employee)
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
    };
    let rows = sqlx::query_as!(
        SummaryRow,
        r#"SELECT id,employee_no,employee_name,org_name,retirement_date::text AS "date!",status::text AS "status!",
                  row_version,confirmed_at FROM retirement_cases ORDER BY created_at DESC,id DESC LIMIT $1 OFFSET $2"#,
        PAGE_SIZE + 1,
        (query.page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let has_next_page = rows.len() > PAGE_SIZE as usize;
    let cases = rows
        .into_iter()
        .take(PAGE_SIZE as usize)
        .map(SummaryRow::view)
        .collect::<Result<Vec<_>, _>>()?;
    let selected = if let Some(id) = query.case_id {
        let r = sqlx::query!(
            r#"SELECT id,employee_no,employee_name,org_name,retirement_date::text AS "date!",status::text AS "status!",
                      row_version,confirmed_at,reason,items AS "items: Json<Vec<RetirementCheck>>" FROM retirement_cases WHERE id=$1"#,
            parse_id(&id)?
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?
        .ok_or_else(missing)?;
        Some(RetirementEntry {
            summary: SummaryRow {
                id: r.id,
                employee_no: r.employee_no,
                employee_name: r.employee_name,
                org_name: r.org_name,
                date: r.date,
                status: r.status,
                row_version: r.row_version,
                confirmed_at: r.confirmed_at,
            }
            .view()?,
            reason: r.reason,
            items: r.items.0,
        })
    } else {
        None
    };
    let (_, today) = db_today(&mut tx).await?;
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(RetirementOverview {
        today,
        items,
        employees,
        cases,
        selected,
        has_next_page,
    })
}

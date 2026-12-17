use super::{
    service::{self, SeverancePayrollOrigin, authorize, missing},
    settlement::SeveranceSettlement,
    timestamp,
};
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    db::{self, Tx, db_error},
    http::search_param,
    rules::like_contains,
    validate::{is_uuid, js_trim, parse_id},
    write,
};
use ax_rules::severance::{SeveranceEvidence, SeveranceResult, derive_severance_window};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

const PAGE_SIZE: i64 = 25;
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct SeveranceWorkspace {
    cases: Vec<SeveranceCase>,
    page: i64,
    page_size: i64,
    total: i64,
    has_next: bool,
    #[schema(required)]
    detail: Option<SeveranceDetail>,
}
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct SeveranceCase {
    id: Uuid,
    employee_no: String,
    employee_name: String,
    org_name: String,
    #[schema(format=Date)]
    retired_on: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct SeveranceDetail {
    #[schema(format=Uuid)]
    case_id: String,
    employee_no: String,
    employee_name: String,
    org_name: String,
    #[schema(format=Date)]
    retired_on: String,
    #[schema(format=Date)]
    hire_date: String,
    #[schema(value_type = Option<SeverancePeriod>,required)]
    window: Value,
    #[schema(value_type = Vec<SeverancePayrollOrigin>)]
    payroll: Value,
    #[schema(required)]
    draft: Option<SeveranceDraft>,
}

// 확정 후에는 저장된 두 기간 경계만 공개하고 확정 전에는 산정 사유일과 일수도 제공한다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct SeverancePeriod {
    #[schema(format=Date)]
    period_start: String,
    #[schema(format=Date)]
    period_end: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable=false,format=Date)]
    event_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(nullable = false)]
    base_days: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct SeveranceDraft {
    id: Uuid,
    row_version: i32,
    #[schema(value_type=SeveranceEvidence)]
    evidence: Value,
    #[schema(value_type=SeveranceResult)]
    result: Value,
    #[schema(required,format=DateTime)]
    finalized_at: Option<String>,
    #[schema(required,value_type=Option<SeveranceSettlement>)]
    settlement: Option<Value>,
}

async fn detail(tx: &mut Tx, case_id: String) -> Result<SeveranceDetail, ApiProblem> {
    let id = parse_id(&case_id)?;
    let selected = sqlx::query!(
        "SELECT employee_no,employee_name,org_name FROM retirement_cases WHERE id=$1 AND status='CONFIRMED'",
        id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let draft = service::stored(tx, id, false).await?;
    let (retired_on, hire_date, window, payroll) =
        if let Some(row) = draft.as_ref().filter(|d| d.finalized_at.is_some()) {
            let snapshot = &row.snapshot;
            let result = &snapshot["result"];
            let window = match (result["periodStart"].as_str(), result["periodEnd"].as_str()) {
                (Some(start), Some(end)) => json!({"periodStart":start,"periodEnd":end}),
                _ => Value::Null,
            };
            (
                snapshot["retiredOn"]
                    .as_str()
                    .ok_or_else(ApiProblem::internal)?
                    .to_owned(),
                snapshot["hireDate"]
                    .as_str()
                    .ok_or_else(ApiProblem::internal)?
                    .to_owned(),
                window,
                snapshot["payrollOrigins"].clone(),
            )
        } else {
            let (retirement, person) = service::employment(tx, id, false).await?;
            let window = derive_severance_window(&retirement.retired_on);
            let rows = service::origins(tx, person.id, window.as_ref()).await?;
            (
                retirement.retired_on,
                person.hire_date,
                json!(window),
                json!(service::public_origins(rows)),
            )
        };
    // 과거 규칙 결과에 없던 totalServiceDays와 serviceExcludedDays는 새로 채우지 않는다.
    let draft = if let Some(row) = draft {
        Some(SeveranceDraft {
            id: row.id,
            row_version: row.row_version,
            evidence: row.snapshot["evidence"].clone(),
            result: row.snapshot["result"].clone(),
            finalized_at: row.finalized_at.map(timestamp).transpose()?,
            settlement: row.settlement,
        })
    } else {
        None
    };
    Ok(SeveranceDetail {
        case_id,
        employee_no: selected.employee_no,
        employee_name: selected.employee_name,
        org_name: selected.org_name,
        retired_on,
        hire_date,
        window,
        payroll,
        draft,
    })
}

pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<SeveranceWorkspace, ApiProblem> {
    let selected = search_param(query, "caseId").filter(|s| !s.is_empty());
    if selected.as_ref().is_some_and(|id| !is_uuid(id)) {
        return Err(missing());
    }
    let invalid = || ApiProblem::invalid("사번/이름 검색어와 페이지 번호를 확인하세요.");
    let raw = search_param(query, "q").unwrap_or_default();
    let q = js_trim(&raw);
    let requested = search_param(query, "page").unwrap_or_else(|| "1".to_owned());
    if q.chars().count() > 80
        || requested.starts_with('0')
        || !requested.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(invalid());
    }
    let requested = requested
        .parse::<i64>()
        .ok()
        .filter(|v| *v <= 9_007_199_254_740_991)
        .ok_or_else(invalid)?;
    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query!("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, crate::policy).await?;
    authorize(session, &actor, false)?;
    let term = (!q.is_empty()).then(|| like_contains(q));
    let total = sqlx::query_scalar!(
        r#"SELECT count(*) AS "total!" FROM retirement_cases WHERE status='CONFIRMED'
           AND ($1::text IS NULL OR employee_no ILIKE $1 OR employee_name ILIKE $1)"#,
        term
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let page = requested.min(((total + PAGE_SIZE - 1) / PAGE_SIZE).max(1));
    let cases = sqlx::query_as!(
        SeveranceCase,
        r#"SELECT id,employee_no,employee_name,org_name,retirement_date::text AS "retired_on!"
           FROM retirement_cases WHERE status='CONFIRMED'
             AND ($1::text IS NULL OR employee_no ILIKE $1 OR employee_name ILIKE $1)
           ORDER BY retirement_date DESC,id DESC LIMIT $2 OFFSET $3"#,
        term,
        PAGE_SIZE,
        (page - 1) * PAGE_SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let detail = if let Some(case_id) = selected {
        Some(detail(&mut tx, case_id).await?)
    } else {
        None
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(SeveranceWorkspace {
        cases,
        page,
        page_size: PAGE_SIZE,
        total,
        has_next: page * PAGE_SIZE < total,
        detail,
    })
}

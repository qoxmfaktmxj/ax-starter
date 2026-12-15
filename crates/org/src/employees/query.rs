//! TS `packages/server/employees/service.ts:65-147` `queryEmployees`와
//! `apps/web/app/api/employees/query/route.ts`의 본문 검사(`employeeQuery.parse`).

use ax_auth::policy::salary_read_audit;
use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::db_error,
    rules::like_contains,
    time::BUSINESS_TIME_ZONE,
    validate::{Fields, expect_object, received},
};
use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::read::{EmployeeRecord, read_scope};

const SORT_FIELDS: &[&str] = &["employeeNo", "name", "orgId", "hireDate", "status"];
/// 건수는 10001행에서 멈춘다(service.ts:100-105, :144-145).
const COUNT_CAP: i32 = 10_001;

// `employeeQuery.parse(body)`. UUID는 원문 문자열이다. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는
// 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeFilters)]
pub struct EmployeeFilters {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub employee_no: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(format = Uuid)]
    pub org_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = EmployeeSort)]
pub struct EmployeeSort {
    pub field: String,
    pub direction: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = EmployeeQuery)]
pub struct EmployeeQuery {
    pub filters: EmployeeFilters,
    #[schema(minimum = 0, maximum = 10000)]
    pub offset: i64,
    #[schema(minimum = 1, maximum = 100)]
    pub limit: i64,
    pub sort: Vec<EmployeeSort>,
}

// EmployeeRow(packages/contracts/employees.ts). 응답은 필드 권한으로 투영한 JSON이라 이 타입은 OpenAPI 계약에만 쓴다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeRow)]
pub struct EmployeeRowSchema {
    #[schema(format = Uuid)]
    id: String,
    employee_no: String,
    name: String,
    #[schema(format = Uuid)]
    org_id: String,
    org_name: String,
    position: String,
    #[schema(format = Date)]
    hire_date: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(format = Date)]
    retired_on: Option<String>,
    row_version: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<String>, nullable)]
    monthly_salary: Option<Option<String>>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct EmployeePage {
    #[schema(value_type = Vec<EmployeeRowSchema>)]
    pub rows: Vec<Value>,
    pub capped_count: i32,
    pub count_capped: bool,
}

/// 키가 있을 때만 읽는다(`.optional()`). 키가 없으면 `Some(None)`.
fn optional<T>(present: bool, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    if present {
        read().map(Some)
    } else {
        Some(None)
    }
}

/// 객체가 아닌 값의 Zod 메시지.
fn not_object(value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected object, received {}",
        received(value)
    )
}

impl EmployeeQuery {
    /// `employeeQuery`(z.object(...).strict(), filters/offset/limit/sort 기본값). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let filters = match object.get("filters") {
            None => Some(EmployeeFilters::default()),
            Some(Value::Object(inner)) => {
                let filters = filters(inner);
                f.nest(&[Value::from("filters")], filters.1);
                filters.0
            }
            other => {
                f.abort("filters", not_object(other));
                None
            }
        };
        let offset = optional(object.contains_key("offset"), || {
            f.int("offset", 0.0, Some(10_000.0))
        })
        .map(|offset| offset.unwrap_or(0));
        let limit = optional(object.contains_key("limit"), || {
            f.int("limit", 1.0, Some(100.0))
        })
        .map(|limit| limit.unwrap_or(50));
        let sort = sort(&mut f, object.get("sort"));
        f.strict(&["filters", "offset", "limit", "sort"]);
        f.finish(|| {
            Some(Self {
                filters: filters?,
                offset: offset?,
                limit: limit?,
                sort: sort?,
            })
        })
    }
}

/// `filters` 객체(strict). 값과 그 실패를 돌려준다.
fn filters(object: &Map<String, Value>) -> (Option<EmployeeFilters>, Fields<'_>) {
    let mut g = Fields::new(object);
    let employee_no = optional(object.contains_key("employeeNo"), || {
        g.sized("employeeNo", 0, 20).map(str::to_owned)
    });
    let name = optional(object.contains_key("name"), || {
        g.sized("name", 0, 80).map(str::to_owned)
    });
    let org_id = g.optional_uuid("orgId");
    let status = optional(object.contains_key("status"), || {
        g.one_of("status", &["ACTIVE", "LEAVE", "RETIRED"])
            .map(str::to_owned)
    });
    g.strict(&["employeeNo", "name", "orgId", "status"]);
    let value = (|| {
        Some(EmployeeFilters {
            employee_no: employee_no?,
            name: name?,
            org_id: org_id?,
            status: status?,
        })
    })();
    (value, g)
}

/// `sort` 배열(최대 2개). 상한을 넘으면 원소를 읽지 않는다(Zod와 같다).
fn sort(f: &mut Fields<'_>, value: Option<&Value>) -> Option<Vec<EmployeeSort>> {
    let items = match value {
        None => return Some(Vec::new()),
        Some(Value::Array(items)) => items,
        other => {
            let message = format!(
                "Invalid input: expected array, received {}",
                received(other)
            );
            f.abort("sort", message);
            return None;
        }
    };
    if items.len() > 2 {
        f.abort("sort", "Too big: expected array to have <=2 items");
        return None;
    }
    let mut out = Some(Vec::with_capacity(items.len()));
    for (index, item) in items.iter().enumerate() {
        let prefix = [Value::from("sort"), Value::from(index)];
        let Value::Object(object) = item else {
            f.abort_path(prefix.to_vec(), not_object(Some(item)));
            out = None;
            continue;
        };
        let mut g = Fields::new(object);
        let field = g.one_of("field", SORT_FIELDS);
        let direction = g.one_of("direction", &["asc", "desc"]);
        g.strict(&["field", "direction"]);
        f.nest(&prefix, g);
        match (field, direction, out.as_mut()) {
            (Some(field), Some(direction), Some(list)) => list.push(EmployeeSort {
                field: field.to_owned(),
                direction: direction.to_owned(),
            }),
            _ => out = None,
        }
    }
    out
}

/// TS `queryEmployees`. 조회 권한과 행 범위(403)를 먼저 보고, 급여 열을 읽을 수 있으면 조회 전에
/// `employee.sensitive_read` 감사(대상 없음)를 남긴다. 정렬 뒤 id 오름차순으로 순서를 고정한다.
/// 빈 문자열 조건은 조건이 없는 것과 같다(TS truthy 검사).
pub async fn query_employees(
    pool: &PgPool,
    actor: &Actor,
    query: EmployeeQuery,
    for_export: bool,
) -> Result<EmployeePage, ApiProblem> {
    let (org, employee) = read_scope(actor, for_export)?;
    let filters = &query.filters;
    let pattern = |value: &Option<String>| {
        value
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(like_contains)
    };
    let employee_no = pattern(&filters.employee_no);
    let name = pattern(&filters.name);
    let org_filter = filters
        .org_id
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(Uuid::parse_str)
        .transpose()
        .map_err(|_| ApiProblem::internal())?;
    let status = filters.status.as_deref().filter(|value| !value.is_empty());
    let slot = |index: usize| {
        query
            .sort
            .get(index)
            .map(|item| (item.field.as_str(), item.direction.as_str()))
            .unzip()
    };
    let (field1, direction1) = slot(0);
    let (field2, direction2) = slot(1);
    if salary_read_audit(actor, for_export) {
        let event = AuditEvent::new(actor, "employee.sensitive_read", AuditOutcome::Success);
        audit::write_failure(pool, event).await?;
    }
    let count = sqlx::query_file_scalar!(
        "src/employees/sql/query/count.sql",
        org,
        employee,
        employee_no,
        name,
        org_filter,
        status
    )
    .fetch_one(pool)
    .await
    .map_err(|error| db_error(&error))?;
    let rows = sqlx::query_file_as!(
        EmployeeRecord,
        "src/employees/sql/query/rows.sql",
        org,
        employee,
        employee_no,
        name,
        org_filter,
        status,
        field1,
        direction1,
        field2,
        direction2,
        query.limit,
        query.offset,
        BUSINESS_TIME_ZONE
    )
    .fetch_all(pool)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(EmployeePage {
        rows: rows
            .into_iter()
            .map(|row| row.project(actor, for_export))
            .collect(),
        capped_count: count.min(COUNT_CAP),
        count_capped: count >= COUNT_CAP,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use serde_json::Value;

    use super::{super::salary_sql::current_salary_sql, EmployeeQuery};

    /// rows.sql의 급여 열은 공유 조각과 같은 문장이다.
    #[test]
    fn rows_sql_uses_the_shared_salary_fragment() {
        let sql = include_str!("sql/query/rows.sql");
        assert!(sql.contains(&current_salary_sql().replace("$tz", "$13")));
    }

    /// `output/task-4.3/zod-vectors.ts`가 Node, Zod 4.6에서 `employeeQuery.safeParse`로 잰 경로와 메시지,
    /// 기본값을 채운 결과.
    #[test]
    fn parse_matches_zod_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/employee-zod.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let cases = fixture["query"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let input = &case["input"];
            match EmployeeQuery::parse(input) {
                Ok(query) => assert_eq!(
                    serde_json::to_value(&query).unwrap(),
                    case["output"],
                    "{input}"
                ),
                Err(problem) => {
                    let issues: Value = problem
                        .issues
                        .as_deref()
                        .unwrap_or_default()
                        .iter()
                        .map(|issue| {
                            serde_json::json!({ "path": issue["path"], "message": issue["message"] })
                        })
                        .collect();
                    assert_eq!(issues, case["issues"], "{input}");
                }
            }
        }
    }
}

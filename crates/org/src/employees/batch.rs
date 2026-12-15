//! TS `packages/server/employees/service.ts:191-450` `saveBatch`와 `apps/web/app/api/employees/batch/route.ts`의
//! 본문 검사(`batchSaveRequest.parse`, 계약 `packages/contracts/employees.ts`).
//!
//! 공통 `command()`가 아닌 인라인 멱등이다(모듈 계획 0.2절). 요청 ID의 SHA-256 키 advisory 잠금과
//! `app_users` FOR UPDATE 아래에서 `command_results`를 직접 조회, 저장한다. 행 오류(422)와 행 버전 충돌(409)도
//! 결과로 저장해 재전송에 같은 상태로 돌려준다.
//!
//! TS는 PG 23505를 422 "이미 사용 중인 사번입니다", 55P03/57014를 503 RETRY로 바꾸려 하지만(service.ts:443-446)
//! drizzle이 DB 오류를 `DrizzleQueryError`(code 없음)로 감싸 그 분기에 닿지 않고 500이다. Rust도 DB 오류는 500이다
//! (`tests/api/employees.test.ts`가 Next 기준선에서 잰 값).

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    str::FromStr,
};

use ax_auth::policy::{Field, can, for_role};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    lock,
    money::Money,
    validate::{Fields, expect_object, received},
    write::{self, RowLock},
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use time::{Date, Month, OffsetDateTime};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    ports::{InitialSalary, PayrollSalaryPort},
    read::scope_filter,
};
use crate::org_master::policy;

/// command_results operation, 감사 action(service.ts:207, :239).
pub const OPERATION: &str = "employee.batch";
const CHANGED: &str = "권한이 변경되었습니다";
const EMPLOYEE_NO: &str = "/^[A-Z0-9-]{1,20}$/";
const SALARY: &str = r"/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/";
const DISCRIMINATOR: &str = "Invalid discriminator value. Expected 'insert' | 'update' | 'delete'";
const NEW_KEYS: &[&str] = &[
    "employeeNo",
    "name",
    "orgId",
    "position",
    "hireDate",
    "status",
    "email",
    "monthlySalary",
];
const UPDATE_KEYS: &[&str] = &[
    "name",
    "position",
    "hireDate",
    "status",
    "email",
    "monthlySalary",
];

// `batchSaveRequest.parse(body)`. 필드 순서가 Zod 출력의 키 순서이고, 그대로 직렬화한 `changes`가 해시 입력이다.
// UUID와 clientRowId는 원문 문자열, name은 trim한 값이다. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는
// 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeValues)]
pub struct NewEmployee {
    employee_no: String,
    name: String,
    #[schema(format = Uuid)]
    org_id: String,
    position: String,
    #[schema(format = Date)]
    hire_date: String,
    status: String,
    email: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<String>, nullable)]
    monthly_salary: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeUpdate)]
pub struct EmployeeChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    position: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(format = Date)]
    hire_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<String>, nullable)]
    monthly_salary: Option<Option<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[schema(as = EmployeeBatchChange)]
pub enum BatchChange {
    #[serde(rename_all = "camelCase")]
    Insert {
        client_row_id: String,
        values: NewEmployee,
    },
    #[serde(rename_all = "camelCase")]
    Update {
        #[schema(format = Uuid)]
        row_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        values: EmployeeChanges,
    },
    #[serde(rename_all = "camelCase")]
    Delete {
        #[schema(format = Uuid)]
        row_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeBatchRequest)]
pub struct BatchSaveRequest {
    #[schema(format = Uuid)]
    request_id: String,
    changes: Vec<BatchChange>,
}

// BatchSaveResult(packages/contracts/employees.ts).
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeBatchIdMap)]
pub struct IdMapItem {
    client_row_id: String,
    #[schema(format = Uuid)]
    row_id: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeBatchVersion)]
pub struct VersionItem {
    #[schema(format = Uuid)]
    row_id: String,
    row_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeBatchRowError)]
pub struct RowError {
    row_key: String,
    field: &'static str,
    message: &'static str,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = EmployeeBatchConflict)]
pub struct Conflict {
    #[schema(format = Uuid)]
    row_id: String,
    current_version: i32,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = EmployeeBatchResult)]
pub enum BatchSaveResult {
    #[serde(rename_all = "camelCase")]
    Saved {
        ok: bool,
        id_map: Vec<IdMapItem>,
        versions: Vec<VersionItem>,
    },
    #[serde(rename_all = "camelCase")]
    Rejected {
        ok: bool,
        row_errors: Vec<RowError>,
        conflicts: Vec<Conflict>,
    },
}

/// 키가 있을 때만 읽는다(`.optional()`). 키가 없으면 `Some(None)`.
fn optional<T>(present: bool, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    if present {
        read().map(Some)
    } else {
        Some(None)
    }
}

fn not_object(value: Option<&Value>) -> String {
    format!(
        "Invalid input: expected object, received {}",
        received(value)
    )
}

/// `/^[A-Z0-9-]{1,20}$/`.
fn is_employee_no(text: &str) -> bool {
    (1..=20).contains(&text.len())
        && text
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-')
}

/// `/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/`.
fn is_salary(text: &str) -> bool {
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let whole_ok = whole == "0" || (digits(whole) && whole.len() <= 16 && !whole.starts_with('0'));
    whole_ok && fraction.is_none_or(|fraction| digits(fraction) && fraction.len() <= 2)
}

/// Zod 4 `z.email()` 정규식
/// `/^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-\.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/`과 같은 판정.
fn is_email(text: &str) -> bool {
    let Some((local, domain)) = text.split_once('@') else {
        return false;
    };
    let local_char =
        |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'\'' | b'+' | b'-' | b'.');
    let local_ok = !local.starts_with('.')
        && !text.contains("..")
        && local.bytes().all(|b| local_char(&b))
        && local
            .bytes()
            .last()
            .is_some_and(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'+' | b'-'));
    let mut labels: Vec<&str> = domain.split('.').collect();
    let Some(top) = labels.pop() else {
        return false;
    };
    let domain_ok = !labels.is_empty()
        && top.len() >= 2
        && top.bytes().all(|b| b.is_ascii_alphabetic())
        && labels.iter().all(|label| {
            label
                .bytes()
                .next()
                .is_some_and(|b| b.is_ascii_alphanumeric())
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        });
    local_ok && domain_ok
}

/// `z.union([z.literal(""), z.email().max(254)])`. 문자열이 아니면 union 오류 "Invalid input"이다.
/// 빈 문자열이 아니면 literal 쪽이 중단 오류라 email 쪽 실패(형식, 길이)를 그대로 낸다.
fn email(h: &mut Fields<'_>, object: &Map<String, Value>) -> Option<String> {
    match object.get("email") {
        Some(Value::String(text)) if text.is_empty() => Some(String::new()),
        Some(Value::String(text)) => {
            let mut ok = true;
            if !is_email(text) {
                h.fail("email", "Invalid email address");
                ok = false;
            }
            if text.chars().count() > 254 {
                h.fail("email", "Too big: expected string to have <=254 characters");
                ok = false;
            }
            ok.then(|| text.clone())
        }
        _ => {
            h.abort("email", "Invalid input");
            None
        }
    }
}

/// `z.union([z.null(), z.string().regex(..)]).optional()`. 바깥 `None`은 실패이고, 안쪽은 키 없음(`None`),
/// null(`Some(None)`), 문자열(`Some(Some)`)이다.
#[allow(clippy::option_option)]
fn salary(h: &mut Fields<'_>, object: &Map<String, Value>) -> Option<Option<Option<String>>> {
    match object.get("monthlySalary") {
        None => Some(None),
        Some(Value::Null) => Some(Some(None)),
        Some(Value::String(_)) => h
            .pattern("monthlySalary", is_salary, SALARY)
            .map(|text| Some(Some(text))),
        Some(_) => {
            h.abort("monthlySalary", "Invalid input");
            None
        }
    }
}

/// `employeeValues`(strict).
fn new_employee(h: &mut Fields<'_>, object: &Map<String, Value>) -> Option<NewEmployee> {
    let employee_no = h.pattern("employeeNo", is_employee_no, EMPLOYEE_NO);
    let name = h.trimmed("name", 1, 80);
    let org_id = h.uuid("orgId");
    let position = h.sized("position", 0, 50);
    let hire_date = h.iso_date("hireDate");
    let status = h.one_of("status", &["ACTIVE", "LEAVE"]);
    let email = email(h, object);
    let monthly_salary = salary(h, object);
    h.strict(NEW_KEYS);
    Some(NewEmployee {
        employee_no: employee_no?,
        name: name?,
        org_id: org_id?,
        position: position?.to_owned(),
        hire_date: hire_date?,
        status: status?.to_owned(),
        email: email?,
        monthly_salary: monthly_salary?,
    })
}

/// `employeeUpdate`(pick().partial().strict().refine(비어 있지 않음)). refine은 중단 오류가 없을 때만 본다.
fn employee_changes(h: &mut Fields<'_>, object: &Map<String, Value>) -> Option<EmployeeChanges> {
    let has = |key: &str| object.contains_key(key);
    let name = optional(has("name"), || h.trimmed("name", 1, 80));
    let position = optional(has("position"), || {
        h.sized("position", 0, 50).map(str::to_owned)
    });
    let hire_date = optional(has("hireDate"), || h.iso_date("hireDate"));
    let status = optional(has("status"), || {
        h.one_of("status", &["ACTIVE", "LEAVE"]).map(str::to_owned)
    });
    let email = optional(has("email"), || email(h, object));
    let monthly_salary = salary(h, object);
    h.strict(UPDATE_KEYS);
    if !h.aborted() && !UPDATE_KEYS.iter().any(|key| has(key)) {
        h.fail_path(Vec::new(), "수정할 필드가 없습니다");
    }
    Some(EmployeeChanges {
        name: name?,
        position: position?,
        hire_date: hire_date?,
        status: status?,
        email: email?,
        monthly_salary: monthly_salary?,
    })
}

/// 하위 객체 `key`를 `read`로 읽고 실패를 `key` 아래로 옮긴다.
fn nested<'a, T>(
    g: &mut Fields<'a>,
    object: &'a Map<String, Value>,
    key: &str,
    read: impl FnOnce(&mut Fields<'a>, &'a Map<String, Value>) -> Option<T>,
) -> Option<T> {
    match object.get(key) {
        Some(Value::Object(inner)) => {
            let mut h = Fields::new(inner);
            let value = read(&mut h, inner);
            g.nest(&[Value::from(key)], h);
            value
        }
        other => {
            g.abort(key, not_object(other));
            None
        }
    }
}

/// `z.number().int().positive()`: 정수 검사(안전 정수 범위 포함) 뒤 >0을 따로 본다.
fn positive(g: &mut Fields<'_>, object: &Map<String, Value>, key: &str) -> Option<i64> {
    let raw = object.get(key).and_then(Value::as_f64);
    let checked = g.int(key, f64::NEG_INFINITY, None);
    if raw.is_some_and(|value| value.is_finite() && value.fract() == 0.0 && value <= 0.0) {
        g.fail(key, "Too small: expected number to be >0");
        None
    } else {
        checked
    }
}

/// `changes` 원소 하나(kind 판별 union, 각 객체 strict).
fn change(f: &mut Fields<'_>, prefix: &[Value], item: &Value) -> Option<BatchChange> {
    let Value::Object(object) = item else {
        f.abort_path(prefix.to_vec(), not_object(Some(item)));
        return None;
    };
    let mut g = Fields::new(object);
    let change = match object.get("kind").and_then(Value::as_str) {
        Some("insert") => {
            let client_row_id = g.sized("clientRowId", 1, 100);
            let values = nested(&mut g, object, "values", new_employee);
            g.strict(&["kind", "clientRowId", "values"]);
            client_row_id
                .zip(values)
                .map(|(client_row_id, values)| BatchChange::Insert {
                    client_row_id: client_row_id.to_owned(),
                    values,
                })
        }
        Some("update") => {
            let row_id = g.uuid("rowId");
            let row_version = positive(&mut g, object, "rowVersion");
            let values = nested(&mut g, object, "values", employee_changes);
            g.strict(&["kind", "rowId", "rowVersion", "values"]);
            (|| {
                Some(BatchChange::Update {
                    row_id: row_id?,
                    row_version: row_version?,
                    values: values?,
                })
            })()
        }
        Some("delete") => {
            let row_id = g.uuid("rowId");
            let row_version = positive(&mut g, object, "rowVersion");
            g.strict(&["kind", "rowId", "rowVersion"]);
            row_id
                .zip(row_version)
                .map(|(row_id, row_version)| BatchChange::Delete {
                    row_id,
                    row_version,
                })
        }
        _ => {
            g.abort_path(vec![Value::from("kind")], DISCRIMINATOR);
            None
        }
    };
    f.nest(prefix, g);
    change
}

/// `changes` 배열(1-100개). 상한을 넘으면 원소를 읽지 않는다(Zod와 같다).
fn changes(f: &mut Fields<'_>, value: Option<&Value>) -> Option<Vec<BatchChange>> {
    let items = match value {
        Some(Value::Array(items)) => items,
        other => {
            let message = format!(
                "Invalid input: expected array, received {}",
                received(other)
            );
            f.abort("changes", message);
            return None;
        }
    };
    if items.len() > 100 {
        f.abort("changes", "Too big: expected array to have <=100 items");
        return None;
    }
    if items.is_empty() {
        f.fail("changes", "Too small: expected array to have >=1 items");
        return None;
    }
    let mut out = Some(Vec::with_capacity(items.len()));
    for (index, item) in items.iter().enumerate() {
        let prefix = [Value::from("changes"), Value::from(index)];
        match (change(f, &prefix, item), out.as_mut()) {
            (Some(change), Some(list)) => list.push(change),
            _ => out = None,
        }
    }
    out
}

/// superRefine: 같은 행(`new:<clientRowId>`, `row:<rowId>` 원문)을 두 번 바꾸면 뒤 원소마다 실패다.
/// 중단 오류가 없을 때만 부르므로 원소는 모두 kind가 맞는 객체이고 키 값은 문자열이다.
fn duplicates(f: &mut Fields<'_>, items: &[Value]) {
    let mut seen = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        let text = |key: &str| item.get(key).and_then(Value::as_str).unwrap_or_default();
        let key = if item.get("kind").and_then(Value::as_str) == Some("insert") {
            format!("new:{}", text("clientRowId"))
        } else {
            format!("row:{}", text("rowId"))
        };
        if !seen.insert(key) {
            f.fail_path(
                vec![Value::from("changes"), Value::from(index)],
                "같은 행을 두 번 변경할 수 없습니다",
            );
        }
    }
}

impl NewEmployee {
    /// 값에 있는 키(changedFields, shape 순서).
    fn keys(&self) -> &'static [&'static str] {
        if self.monthly_salary.is_some() {
            NEW_KEYS
        } else {
            &NEW_KEYS[..NEW_KEYS.len() - 1]
        }
    }
}

impl EmployeeChanges {
    /// 값에 있는 키(changedFields, pick 순서).
    fn keys(&self) -> Vec<&'static str> {
        let present = [
            self.name.is_some(),
            self.position.is_some(),
            self.hire_date.is_some(),
            self.status.is_some(),
            self.email.is_some(),
            self.monthly_salary.is_some(),
        ];
        UPDATE_KEYS
            .iter()
            .zip(present)
            .filter_map(|(key, present)| present.then_some(*key))
            .collect()
    }
}

impl BatchSaveRequest {
    /// `batchSaveRequest`(strict, superRefine). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let changes = changes(&mut f, object.get("changes"));
        f.strict(&["requestId", "changes"]);
        if let (false, Some(Value::Array(items))) = (f.aborted(), object.get("changes")) {
            duplicates(&mut f, items);
        }
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                changes: changes?,
            })
        })
    }

    /// 해시 입력: Zod 출력의 `changes` 배열(요청 순서 그대로, service.ts:222-224).
    pub fn hash_input(&self) -> Value {
        json!(self.changes)
    }
}

/// 잠근 대상 사원(target.sql).
struct Target {
    id: Uuid,
    status: String,
    row_version: i32,
}

/// 트랜잭션 결과. `replay`는 저장 결과를 그대로 돌려준 경우다.
struct Outcome {
    status: StatusCode,
    result: Value,
    replay: bool,
}

/// TS `ctx.fieldGrants[field]?.write`.
fn can_write(actor: &Actor, field: Field) -> bool {
    for_role(&actor.role_code)
        .field_grants
        .get(&field)
        .is_some_and(|grant| grant.write)
}

async fn failure(pool: &PgPool, actor: &Actor, outcome: AuditOutcome) -> Result<(), ApiProblem> {
    audit::write_failure(pool, AuditEvent::new(actor, OPERATION, outcome)).await
}

/// 본문 오류 감사(route.ts:19-21). 감사를 쓴 뒤 `problem`을 돌려준다.
pub async fn rejected(pool: &PgPool, actor: &Actor, problem: ApiProblem) -> ApiProblem {
    match failure(pool, actor, AuditOutcome::Failed).await {
        Ok(()) => problem,
        Err(error) => error,
    }
}

/// TS `saveBatch`. 상태와 결과 본문(`BatchSaveResult`)을 돌려준다. 저장 권한이 없으면 DENIED 감사 뒤 403,
/// 트랜잭션이 오류로 끝나면 403은 DENIED, 나머지는 FAILED 감사다. 새로 저장한 행 오류와 충돌도 FAILED 감사를
/// 남기고, 재전송에는 감사가 없다.
pub async fn save_batch(
    pool: &PgPool,
    actor: &Actor,
    salaries: &dyn PayrollSalaryPort,
    request: &BatchSaveRequest,
) -> Result<(StatusCode, Value), ApiProblem> {
    for change in &request.changes {
        let (permission, salary, contact) = match change {
            BatchChange::Insert { values, .. } => {
                (Permission::EmpCreate, values.monthly_salary.is_some(), true)
            }
            BatchChange::Update { values, .. } => (
                Permission::EmpUpdate,
                values.monthly_salary.is_some(),
                values.email.is_some(),
            ),
            BatchChange::Delete { .. } => (Permission::EmpDelete, false, false),
        };
        let denied = if !can(actor, permission) {
            Some("저장 권한이 없습니다")
        } else if salary && !can_write(actor, Field::Salary) {
            Some("급여 수정 권한이 없습니다")
        } else if contact && !can_write(actor, Field::Contact) {
            Some("연락처 수정 권한이 없습니다")
        } else {
            None
        };
        if let Some(message) = denied {
            failure(pool, actor, AuditOutcome::Denied).await?;
            return Err(ApiProblem::forbidden(message));
        }
    }
    let hash = command::digest(&request.hash_input());
    match transaction(pool, actor, salaries, request, &hash).await {
        Ok(outcome) => {
            if outcome.status != StatusCode::OK && !outcome.replay {
                failure(pool, actor, AuditOutcome::Failed).await?;
            }
            Ok((outcome.status, outcome.result))
        }
        Err(problem) => {
            let outcome = if problem.status == StatusCode::FORBIDDEN {
                AuditOutcome::Denied
            } else {
                AuditOutcome::Failed
            };
            failure(pool, actor, outcome).await?;
            Err(problem)
        }
    }
}

async fn transaction(
    pool: &PgPool,
    actor: &Actor,
    salaries: &dyn PayrollSalaryPort,
    request: &BatchSaveRequest,
    hash: &str,
) -> Result<Outcome, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    match locked(&mut tx, actor, salaries, request, hash).await {
        Ok(outcome) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(outcome)
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            Err(problem)
        }
    }
}

/// service.ts:230-431.
async fn locked(
    tx: &mut Tx,
    actor: &Actor,
    salaries: &dyn PayrollSalaryPort,
    request: &BatchSaveRequest,
    hash: &str,
) -> Result<Outcome, ApiProblem> {
    sqlx::query("SET LOCAL lock_timeout = '5s'")
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let key = lock::sha256_key(&format!(
        "{}:employee.batch:{}",
        actor.actor_id, request.request_id
    ));
    lock::xact_key(tx, key).await?;
    let prior = command::lookup(tx, actor.actor_id, OPERATION, &request.request_id).await?;
    let current = write::reload(tx, actor, RowLock::Update, policy)
        .await?
        .filter(|current| current.authz_version == actor.authz_version)
        .ok_or_else(|| ApiProblem::forbidden(CHANGED))?;
    if let Some(prior) = prior {
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "같은 요청 ID에 다른 내용이 있습니다",
                "IDEMPOTENCY_KEY_REUSED",
            ));
        }
        if prior.authz_version != current.authz_version {
            return Err(ApiProblem::forbidden(CHANGED));
        }
        let status = u16::try_from(prior.http_status)
            .ok()
            .and_then(|status| StatusCode::from_u16(status).ok())
            .ok_or_else(ApiProblem::internal)?;
        return Ok(Outcome {
            status,
            result: prior.result,
            replay: true,
        });
    }

    // 수정, 삭제 대상은 원문 rowId를 중복 없이 문자열 순서로 잠근다(service.ts:271-294).
    let ids: BTreeSet<&str> = request
        .changes
        .iter()
        .filter_map(|change| match change {
            BatchChange::Update { row_id, .. } | BatchChange::Delete { row_id, .. } => {
                Some(row_id.as_str())
            }
            BatchChange::Insert { .. } => None,
        })
        .collect();
    let mut targets = BTreeMap::new();
    for raw in ids {
        let (org, employee) = scope_filter(actor).binds()?;
        let id = Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())?;
        let row = sqlx::query_file_as!(
            Target,
            "src/employees/sql/batch/target.sql",
            id,
            org,
            employee
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| ApiProblem::not_found("저장 대상 사원을 찾을 수 없습니다"))?;
        targets.insert(raw, row);
    }
    let target = |raw: &str| targets.get(raw).ok_or_else(ApiProblem::internal);

    let mut found = HashSet::new();
    for change in &request.changes {
        if let BatchChange::Insert { values, .. } = change {
            let raw = values.org_id.as_str();
            if found.contains(raw) {
                continue;
            }
            let id = Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())?;
            let exists = sqlx::query_file_scalar!("src/employees/sql/batch/organization.sql", id)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            if exists.is_some() {
                found.insert(raw);
            }
        }
    }

    let mut row_errors = Vec::new();
    let mut conflicts = Vec::new();
    // TS `principal.orgId !== change.values.orgId`: DB의 소문자 조직 id와 원문 문자열 비교다.
    let home = actor.org_id.map(|org| org.to_string());
    for change in &request.changes {
        if let BatchChange::Insert {
            client_row_id,
            values,
        } = change
        {
            let raw = values.org_id.as_str();
            if !found.contains(raw)
                || (actor.data_scope == DataScope::Org && home.as_deref() != Some(raw))
                || actor.data_scope == DataScope::SelfOnly
            {
                row_errors.push(RowError {
                    row_key: client_row_id.clone(),
                    field: "orgId",
                    message: "허용된 조직이 아닙니다",
                });
            }
        }
    }
    for change in &request.changes {
        let (row_id, row_version, salary) = match change {
            BatchChange::Insert { .. } => continue,
            BatchChange::Update {
                row_id,
                row_version,
                values,
            } => (row_id, *row_version, values.monthly_salary.is_some()),
            BatchChange::Delete {
                row_id,
                row_version,
            } => (row_id, *row_version, false),
        };
        let row = target(row_id)?;
        if salary {
            row_errors.push(RowError {
                row_key: row.id.to_string(),
                field: "monthlySalary",
                message: "기존 사원의 월급은 급여 기준 관리에서 효력일과 함께 변경하세요.",
            });
        }
        if row.status == "RETIRED" {
            row_errors.push(RowError {
                row_key: row.id.to_string(),
                field: "status",
                message: "퇴직 사원 원장은 변경할 수 없습니다.",
            });
        }
        if i64::from(row.row_version) != row_version {
            conflicts.push(Conflict {
                row_id: row.id.to_string(),
                current_version: row.row_version,
            });
        }
    }
    if !row_errors.is_empty() || !conflicts.is_empty() {
        let status = if conflicts.is_empty() {
            StatusCode::UNPROCESSABLE_ENTITY
        } else {
            StatusCode::CONFLICT
        };
        let result = json!(BatchSaveResult::Rejected {
            ok: false,
            row_errors,
            conflicts,
        });
        command::store(
            tx,
            actor.actor_id,
            OPERATION,
            &request.request_id,
            hash,
            current.authz_version,
            status.as_u16(),
            &result,
        )
        .await?;
        return Ok(Outcome {
            status,
            result,
            replay: false,
        });
    }

    let mut id_map = Vec::new();
    let mut versions = Vec::new();
    let mut changed: Vec<&'static str> = Vec::new();
    let mut add = |keys: &[&'static str]| {
        for key in keys {
            if !changed.contains(key) {
                changed.push(key);
            }
        }
    };
    for change in &request.changes {
        match change {
            BatchChange::Insert {
                client_row_id,
                values,
            } => {
                let id = Uuid::new_v4();
                let org_id = Uuid::parse_str(&values.org_id).map_err(|_| ApiProblem::internal())?;
                let salary = values.monthly_salary.clone().flatten();
                sqlx::query_file!(
                    "src/employees/sql/batch/insert.sql",
                    id,
                    values.employee_no,
                    values.name,
                    org_id,
                    values.position,
                    values.hire_date,
                    values.status,
                    values.email,
                    salary
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                let monthly_salary = salary
                    .as_deref()
                    .map(Money::from_str)
                    .transpose()
                    .map_err(|_| ApiProblem::internal())?;
                let input = InitialSalary {
                    employee_id: id,
                    org_id,
                    monthly_salary,
                    hire_date: date(&values.hire_date)?,
                    actor_id: actor.actor_id,
                };
                salaries.initialize(tx, input).await?;
                id_map.push(IdMapItem {
                    client_row_id: client_row_id.clone(),
                    row_id: id.to_string(),
                });
                versions.push(VersionItem {
                    row_id: id.to_string(),
                    row_version: 1,
                });
                add(values.keys());
            }
            BatchChange::Update { row_id, values, .. } => {
                let row = target(row_id)?;
                let next = row
                    .row_version
                    .checked_add(1)
                    .ok_or_else(ApiProblem::internal)?;
                sqlx::query_file!(
                    "src/employees/sql/batch/update.sql",
                    row.id,
                    values.name,
                    values.position,
                    values.hire_date,
                    values.status,
                    values.email,
                    next,
                    OffsetDateTime::now_utc()
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                versions.push(VersionItem {
                    row_id: row.id.to_string(),
                    row_version: next,
                });
                add(&values.keys());
            }
            BatchChange::Delete { row_id, .. } => {
                let row = target(row_id)?;
                let next = row
                    .row_version
                    .checked_add(1)
                    .ok_or_else(ApiProblem::internal)?;
                sqlx::query_file!(
                    "src/employees/sql/batch/delete.sql",
                    row.id,
                    OffsetDateTime::now_utc(),
                    next
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                versions.push(VersionItem {
                    row_id: row.id.to_string(),
                    row_version: next,
                });
            }
        }
    }
    let mut event = AuditEvent::new(actor, OPERATION, AuditOutcome::Success);
    event.subject_ids = versions.iter().map(|item| item.row_id.clone()).collect();
    event.changed_fields = changed.iter().map(|key| (*key).to_owned()).collect();
    audit::write(tx, event).await?;
    let result = json!(BatchSaveResult::Saved {
        ok: true,
        id_map,
        versions,
    });
    command::store(
        tx,
        actor.actor_id,
        OPERATION,
        &request.request_id,
        hash,
        current.authz_version,
        StatusCode::OK.as_u16(),
        &result,
    )
    .await?;
    Ok(Outcome {
        status: StatusCode::OK,
        result,
        replay: false,
    })
}

/// 검증한 `YYYY-MM-DD`.
fn date(text: &str) -> Result<Date, ApiProblem> {
    let year = text.get(0..4).and_then(|part| part.parse::<i32>().ok());
    let month = text.get(5..7).and_then(|part| part.parse::<u8>().ok());
    let day = text.get(8..10).and_then(|part| part.parse::<u8>().ok());
    let (Some(year), Some(month), Some(day)) = (year, month, day) else {
        return Err(ApiProblem::internal());
    };
    Month::try_from(month)
        .ok()
        .and_then(|month| Date::from_calendar_date(year, month, day).ok())
        .ok_or_else(ApiProblem::internal)
}

/// TS retirement/service.ts:307-313. 퇴직일과 행 버전(`expected_row_version + 1`)을 쓴다. 호출 측이 사원 행을
/// 잠그고 읽은 행 버전을 넘긴다.
pub async fn retire(
    tx: &mut Tx,
    employee_id: Uuid,
    retired_on: Date,
    expected_row_version: i32,
    at: OffsetDateTime,
) -> Result<(), ApiProblem> {
    let next = expected_row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    sqlx::query_file!(
        "src/employees/sql/retire.sql",
        employee_id,
        retired_on,
        next,
        at
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{BatchSaveRequest, OPERATION, is_email, is_salary};

    fn fixture(path: &str) -> Value {
        let path = format!("{}/{path}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
    }

    /// `scripts/command-vectors.mjs employees`가 TS 호출 지점(route.ts:18, service.ts:222-224)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("../kernel/tests/fixtures/command-vectors/employees.json");
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0]["operation"], OPERATION);
        let cases = operations[0]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 3);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let hashed = BatchSaveRequest::parse(&case["body"]).unwrap().hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
    }

    /// `output/task-4.3/zod-vectors.ts`가 Node, Zod 4.6에서 `batchSaveRequest.safeParse`로 잰 경로와 메시지.
    /// 통과한 입력은 Zod 출력의 `changes`를 JSON.stringify한 문자열과 해시 입력이 같다.
    #[test]
    fn parse_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/employee-zod.json");
        let cases = fixture["batch"].as_array().unwrap();
        assert!(cases.len() > 60);
        let mut passed = 0;
        for case in cases {
            let input = &case["input"];
            match BatchSaveRequest::parse(input) {
                Ok(request) => {
                    assert_eq!(
                        command::stringify(&request.hash_input()),
                        command::stringify(&case["output"]["changes"]),
                        "{input}"
                    );
                    passed += 1;
                }
                Err(problem) => {
                    let issues: Value = problem
                        .issues
                        .as_deref()
                        .unwrap_or_default()
                        .iter()
                        .map(|issue| json!({ "path": issue["path"], "message": issue["message"] }))
                        .collect();
                    assert_eq!(issues, case["issues"], "{input}");
                }
            }
        }
        assert_eq!(passed, 3);
    }

    #[test]
    fn email_and_salary_match_zod_regexes() {
        for text in [
            "a@b.co",
            "user.name+tag@sub.example.co",
            "a.-@b.co",
            "-@b.co",
            "a@1.co",
            "a@b-.co",
            "a'b@c.co",
        ] {
            assert!(is_email(text), "{text}");
        }
        for text in [
            "a@b",
            "a@b.c",
            "a..b@c.co",
            ".a@b.co",
            "a@-b.co",
            "a'@b.co",
            "a@b.co.",
            "a@@b.co",
            "a@b_c.co",
            "가@b.co",
            " a@b.co",
            "@b.co",
        ] {
            assert!(!is_email(text), "{text}");
        }
        for text in ["0", "0.1", "1234567890123456.99", "10"] {
            assert!(is_salary(text), "{text}");
        }
        for text in [
            "",
            "01",
            "1.",
            "1.234",
            "-1",
            "12345678901234567",
            "1.2.3",
            "٣",
        ] {
            assert!(!is_salary(text), "{text}");
        }
    }
}

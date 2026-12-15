//! TS `packages/server/hr-register/service.ts` `getHrRegister`, `saveHrRegister`와
//! `packages/contracts/hr-register.ts`의 `hrRegisterCommand`, `hrRegisterQuery`.
//!
//! 공통 `command()`가 아닌 인라인 멱등이다(모듈 계획 0.2절 인라인 표). 요청 계정을 `app_users` FOR NO KEY
//! UPDATE로 잠그고 `command_results`를 직접 조회, 저장한다. 저장하는 결과는 성공(200)뿐이고 업무 오류는
//! 트랜잭션을 되돌린 뒤 실패 감사만 남긴다. TS는 advisory 잠금을 쓰지 않는다.

use ax_auth::policy::can;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    rules::like_contains,
    time::business_date,
    validate::{Fields, expect_object, js_number, js_trim},
    write::{self, RowLock},
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    common::{optional, search_params},
    org_master::{iso, nullable_uuid, policy},
};

/// command_results operation(service.ts:27).
pub const OPERATION: &str = "hr.register";
const DENIED: &str = "인사 기준과 발령을 관리할 권한이 없습니다";
const DISCRIMINATOR: &str =
    "Invalid discriminator value. Expected 'createBasis' | 'applyAppointment'";
const CODE: &str = "/^[A-Za-z0-9_-]+$/";
const KINDS: &[&str] = &["GRADE", "POSITION", "REASON"];
const HISTORY_PAGE: i64 = 20;

// `hrRegisterCommand.parse(body)`. 필드 순서가 Zod 출력의 키 순서이고 그대로 직렬화한 값이 해시 입력이다.
// UUID는 원문 문자열, code는 trim 뒤 대문자, name은 trim한 값이다. OpenAPI 계약에 설명이 들어가지 않도록
// 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "action")]
#[schema(as = HrRegisterCommand)]
pub enum HrRegisterCommand {
    #[serde(rename = "createBasis", rename_all = "camelCase")]
    CreateBasis {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(value_type = String)]
        kind: &'static str,
        code: String,
        name: String,
    },
    #[serde(rename = "applyAppointment", rename_all = "camelCase")]
    ApplyAppointment {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Date)]
        effective_date: String,
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(format = Uuid)]
        grade_id: Option<String>,
        #[schema(format = Uuid)]
        position_id: Option<String>,
        #[schema(format = Uuid)]
        reason_id: String,
    },
}

// `hrRegisterQuery.parse(Object.fromEntries(searchParams))`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrRegisterQuery {
    employee: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    employee_id: Option<String>,
    history_page: i64,
}

// HrRegister(packages/contracts/hr-register.ts).
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = HrRegister)]
pub struct HrRegister {
    #[schema(format = Date)]
    effective_date: String,
    basis: Vec<HrBasis>,
    organizations: Vec<HrOrganization>,
    employees: Vec<HrEmployee>,
    selected: Option<HrEmployee>,
    history: Vec<HrAppointment>,
    has_next_history_page: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = HrBasis)]
pub struct HrBasis {
    id: Uuid,
    #[schema(value_type = String)]
    kind: String,
    code: String,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = HrOrganization)]
pub struct HrOrganization {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = HrAssignment)]
pub struct HrAssignment {
    org_id: Uuid,
    org_name: String,
    position: String,
    grade: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = HrEmployee)]
pub struct HrEmployee {
    id: Uuid,
    employee_no: String,
    name: String,
    row_version: i32,
    assignment: HrAssignment,
}

// before, after는 저장한 jsonb 그대로다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = HrAppointment)]
pub struct HrAppointment {
    id: Uuid,
    #[schema(format = Date)]
    effective_date: String,
    reason: String,
    #[schema(value_type = HrAssignment)]
    before: Value,
    #[schema(value_type = HrAssignment)]
    after: Value,
}

/// `z.string().trim().min(1).max(20).regex(/^[A-Za-z0-9_-]+$/).transform(toUpperCase)`. 길이와 정규식 실패를
/// 함께 낸다(빈 값은 min과 regex 둘 다).
fn basis_code(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = js_trim(f.string(key)?);
    let length = value.chars().count();
    let mut ok = true;
    if length < 1 {
        f.fail(key, "Too small: expected string to have >=1 characters");
        ok = false;
    }
    if length > 20 {
        f.fail(key, "Too big: expected string to have <=20 characters");
        ok = false;
    }
    let pattern = !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if !pattern {
        f.fail(key, format!("Invalid string: must match pattern {CODE}"));
        ok = false;
    }
    ok.then(|| value.to_ascii_uppercase())
}

impl HrRegisterCommand {
    /// `hrRegisterCommand`(action 판별 union, 각 객체 strict). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        match object.get("action").and_then(Value::as_str) {
            Some("createBasis") => {
                let request_id = f.uuid("requestId");
                let kind = f.one_of("kind", KINDS);
                let code = basis_code(&mut f, "code");
                let name = f.trimmed("name", 1, 50);
                f.strict(&["action", "requestId", "kind", "code", "name"]);
                f.finish(|| {
                    Some(Self::CreateBasis {
                        request_id: request_id?,
                        kind: kind?,
                        code: code?,
                        name: name?,
                    })
                })
            }
            Some("applyAppointment") => {
                let request_id = f.uuid("requestId");
                let employee_id = f.uuid("employeeId");
                let row_version = f.positive("rowVersion", None);
                let effective_date = f.iso_date("effectiveDate");
                let org_id = f.uuid("orgId");
                let grade_id = nullable_uuid(&mut f, "gradeId", object.get("gradeId"));
                let position_id = nullable_uuid(&mut f, "positionId", object.get("positionId"));
                let reason_id = f.uuid("reasonId");
                f.strict(&[
                    "action",
                    "requestId",
                    "employeeId",
                    "rowVersion",
                    "effectiveDate",
                    "orgId",
                    "gradeId",
                    "positionId",
                    "reasonId",
                ]);
                f.finish(|| {
                    Some(Self::ApplyAppointment {
                        request_id: request_id?,
                        employee_id: employee_id?,
                        row_version: row_version?,
                        effective_date: effective_date?,
                        org_id: org_id?,
                        grade_id: grade_id?,
                        position_id: position_id?,
                        reason_id: reason_id?,
                    })
                })
            }
            _ => {
                f.abort("action", DISCRIMINATOR);
                f.finish(|| None)
            }
        }
    }

    /// 해시 입력 `JSON.stringify(request)`(service.ts:326-328).
    pub fn hash_input(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    fn request_id(&self) -> &str {
        match self {
            Self::CreateBasis { request_id, .. } | Self::ApplyAppointment { request_id, .. } => {
                request_id
            }
        }
    }

    /// 감사 action(service.ts:322-325).
    fn action(&self) -> &'static str {
        match self {
            Self::CreateBasis { .. } => "hr.register.basis.create",
            Self::ApplyAppointment { .. } => "hr.register.appointment.apply",
        }
    }
}

impl HrRegisterQuery {
    /// `hrRegisterQuery`(z.object, 정의 밖 키는 버린다). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object = search_params(query);
        let mut f = Fields::new(&object);
        let employee = optional(object.contains_key("employee"), || {
            f.trimmed("employee", 0, 80)
        });
        let employee_id = f.optional_uuid("employeeId");
        // z.coerce.number().int().positive().max(100000).default(1)
        let history_page = match object.get("historyPage").and_then(Value::as_str) {
            Some(text) => f.checked_positive("historyPage", js_number(text), Some(100_000.0)),
            None => Some(1),
        };
        f.finish(|| {
            Some(Self {
                employee: employee?.unwrap_or_default(),
                employee_id: employee_id?,
                history_page: history_page?,
            })
        })
    }
}

fn denied() -> ApiProblem {
    ApiProblem::forbidden(DENIED)
}

fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

/// service.ts:42-64 `authorize`. 요청 시점 범위와 권한을 본 뒤 계정을 다시 읽는다(쓰기는 FOR NO KEY UPDATE).
async fn authorize(tx: &mut Tx, session: &Actor, lock: RowLock) -> Result<Actor, ApiProblem> {
    if session.data_scope != DataScope::All || !can(session, Permission::HrRegisterManage) {
        return Err(denied());
    }
    write::reload(tx, session, lock, policy)
        .await?
        .filter(|current| {
            current.authz_version == session.authz_version
                && current.data_scope == DataScope::All
                && current.permissions.contains(&Permission::HrRegisterManage)
        })
        .ok_or_else(denied)
}

struct EmployeeRow {
    id: Uuid,
    employee_no: String,
    name: String,
    row_version: i32,
    org_id: Uuid,
    org_name: String,
    position: String,
}

impl EmployeeRow {
    fn into_employee(self, grade: String) -> HrEmployee {
        HrEmployee {
            id: self.id,
            employee_no: self.employee_no,
            name: self.name,
            row_version: self.row_version,
            assignment: HrAssignment {
                org_id: self.org_id,
                org_name: self.org_name,
                position: self.position,
                grade,
            },
        }
    }
}

struct HistoryRow {
    id: Uuid,
    effective_date: time::Date,
    reason: String,
    before_assignment: Value,
    after_assignment: Value,
}

/// TS `latest?.after.grade ?? ""`.
fn grade_of(latest: Option<&HistoryRow>) -> String {
    latest
        .and_then(|row| row.after_assignment.get("grade"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

async fn history(
    tx: &mut Tx,
    employee: Uuid,
    limit: i64,
    offset: i64,
) -> Result<Vec<HistoryRow>, ApiProblem> {
    sqlx::query_file_as!(
        HistoryRow,
        "src/hr_register/sql/read/history.sql",
        employee,
        limit,
        offset
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

/// 업무 기준 시간대의 오늘(TS `businessDate(new Date())`, 앱 시계).
fn today() -> String {
    iso(business_date(OffsetDateTime::now_utc()))
}

/// TS `getHrRegister`. 조회 조건 422는 route가 먼저 낸다. 읽기 전용 REPEATABLE READ 트랜잭션이다.
pub async fn read(
    pool: &PgPool,
    session: &Actor,
    query: HrRegisterQuery,
) -> Result<HrRegister, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    authorize(&mut tx, session, RowLock::Unlocked).await?;
    let basis = sqlx::query_file_as!(HrBasis, "src/hr_register/sql/read/basis.sql")
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let organizations =
        sqlx::query_file_as!(HrOrganization, "src/hr_register/sql/read/organizations.sql")
            .fetch_all(&mut *tx)
            .await
            .map_err(|error| db_error(&error))?;
    let employees = if query.employee.is_empty() {
        Vec::new()
    } else {
        sqlx::query_file_as!(
            EmployeeRow,
            "src/hr_register/sql/read/search.sql",
            like_contains(&query.employee)
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
    };
    let mut selected = None;
    let mut rows = Vec::new();
    if let Some(raw) = &query.employee_id {
        let employee = sqlx::query_file_as!(
            EmployeeRow,
            "src/hr_register/sql/read/employee.sql",
            parse_id(raw)?
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(|| ApiProblem::not_found("사원을 찾을 수 없습니다"))?;
        let offset = (query.history_page - 1) * HISTORY_PAGE;
        rows = history(&mut tx, employee.id, HISTORY_PAGE + 1, offset).await?;
        let grade = if query.history_page == 1 {
            grade_of(rows.first())
        } else {
            grade_of(history(&mut tx, employee.id, 1, 0).await?.first())
        };
        selected = Some(employee.into_employee(grade));
    }
    tx.commit().await.map_err(|error| db_error(&error))?;
    let has_next_history_page = rows.len() > 20;
    Ok(HrRegister {
        effective_date: today(),
        basis,
        organizations,
        employees: employees
            .into_iter()
            .map(|row| row.into_employee(String::new()))
            .collect(),
        selected,
        history: rows
            .into_iter()
            .take(20)
            .map(|row| HrAppointment {
                id: row.id,
                effective_date: iso(row.effective_date),
                reason: row.reason,
                before: row.before_assignment,
                after: row.after_assignment,
            })
            .collect(),
        has_next_history_page,
    })
}

/// 성공한 변경의 결과와 감사 내용.
struct Change {
    id: Uuid,
    subject_ids: Vec<String>,
    changed_fields: Vec<String>,
}

/// TS `saveHrRegister`. 트랜잭션이 오류로 끝나면 별도 연결로 실패 감사(403은 DENIED, 나머지 FAILED)를
/// 쓴다. 발령이면 대상은 본문의 사원 id 원문이다(service.ts:400-409).
pub async fn save(
    pool: &PgPool,
    session: &Actor,
    input: HrRegisterCommand,
) -> Result<Value, ApiProblem> {
    match transaction(pool, session, &input).await {
        Ok(body) => Ok(body),
        Err(problem) => {
            let outcome = if problem.status == StatusCode::FORBIDDEN {
                AuditOutcome::Denied
            } else {
                AuditOutcome::Failed
            };
            let mut event = AuditEvent::new(session, input.action(), outcome);
            if let HrRegisterCommand::ApplyAppointment { employee_id, .. } = &input {
                event.subject_ids = vec![employee_id.clone()];
            }
            audit::write_failure(pool, event).await?;
            Err(problem)
        }
    }
}

async fn transaction(
    pool: &PgPool,
    session: &Actor,
    input: &HrRegisterCommand,
) -> Result<Value, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    match locked(&mut tx, session, input).await {
        Ok(body) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(body)
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            Err(problem)
        }
    }
}

/// service.ts:330-399.
async fn locked(
    tx: &mut Tx,
    session: &Actor,
    input: &HrRegisterCommand,
) -> Result<Value, ApiProblem> {
    let actor = authorize(tx, session, RowLock::NoKeyUpdate).await?;
    let hash = command::digest(&input.hash_input());
    if let Some(prior) = command::lookup(tx, actor.actor_id, OPERATION, input.request_id()).await? {
        if prior.authz_version != actor.authz_version {
            return Err(ApiProblem::forbidden("권한이 변경되었습니다"));
        }
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "같은 요청 ID에 다른 내용이 있습니다",
                "IDEMPOTENCY_KEY_REUSED",
            ));
        }
        return Ok(prior.result);
    }
    let change = match input {
        HrRegisterCommand::CreateBasis {
            kind, code, name, ..
        } => {
            let id = sqlx::query_file_scalar!(
                "src/hr_register/sql/save/basis_insert.sql",
                kind,
                code,
                name
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| {
                ApiProblem::conflict("같은 구분에 등록된 코드입니다", "DUPLICATE_CODE")
            })?;
            Change {
                id,
                subject_ids: vec![id.to_string()],
                changed_fields: ["kind", "code", "name"].map(str::to_owned).to_vec(),
            }
        }
        HrRegisterCommand::ApplyAppointment { .. } => apply(tx, actor.actor_id, input).await?,
    };
    let result = json!({ "id": change.id });
    command::store(
        tx,
        actor.actor_id,
        OPERATION,
        input.request_id(),
        &hash,
        actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(session, input.action(), AuditOutcome::Success);
    event.subject_ids = change.subject_ids;
    event.changed_fields = change.changed_fields;
    audit::write(tx, event).await?;
    Ok(result)
}

struct BasisRow {
    id: Uuid,
    kind: String,
    name: String,
}

/// service.ts:186-316 `applyAppointment`.
async fn apply(
    tx: &mut Tx,
    actor_id: Uuid,
    input: &HrRegisterCommand,
) -> Result<Change, ApiProblem> {
    let HrRegisterCommand::ApplyAppointment {
        employee_id,
        row_version,
        effective_date,
        org_id,
        grade_id,
        position_id,
        reason_id,
        ..
    } = input
    else {
        return Err(ApiProblem::internal());
    };
    let employee = sqlx::query_file!(
        "src/hr_register/sql/save/employee_lock.sql",
        parse_id(employee_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::not_found("사원을 찾을 수 없습니다"))?;
    if employee.status == "RETIRED" {
        return Err(ApiProblem::conflict(
            "퇴직 사원에게는 발령을 적용할 수 없습니다.",
            "RETIRED_EMPLOYEE",
        ));
    }
    if i64::from(employee.row_version) != *row_version {
        return Err(ApiProblem::conflict(
            "다른 사용자가 사원을 변경했습니다. 다시 조회하세요",
            "VERSION_CONFLICT",
        ));
    }
    let latest = history(tx, employee.id, 1, 0).await?.into_iter().next();
    // TS는 YYYY-MM-DD 문자열로 비교한다.
    let effective = effective_date.as_str();
    if effective > today().as_str()
        || effective < iso(employee.hire_date).as_str()
        || latest
            .as_ref()
            .is_some_and(|row| effective < iso(row.effective_date).as_str())
    {
        return Err(ApiProblem::invalid(
            "입사일과 최근 발령일 이후부터 오늘까지의 시행일을 선택하세요",
        ));
    }
    let org = sqlx::query_file!(
        "src/hr_register/sql/save/organization.sql",
        parse_id(org_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::invalid("발령 조직을 다시 선택하세요"))?;
    if org.id != employee.org_id {
        let linked = sqlx::query_file_scalar!("src/hr_register/sql/save/linked.sql", employee.id)
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
        if linked {
            return Err(ApiProblem::conflict(
                "이동 전 사원의 계정 연결과 조직 책임자 지정을 해제하세요",
                "LINKED_EMPLOYEE",
            ));
        }
    }
    let ids = std::iter::once(reason_id)
        .chain(grade_id)
        .chain(position_id)
        .map(|raw| parse_id(raw))
        .collect::<Result<Vec<_>, _>>()?;
    let basis = sqlx::query_file_as!(BasisRow, "src/hr_register/sql/save/basis.sql", &ids)
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    // TS `item.id === request.reasonId`: DB의 소문자 id와 본문 원문을 문자열로 비교한다.
    let find = |raw: Option<&String>, kind: &str| {
        raw.and_then(|raw| {
            basis
                .iter()
                .find(|row| row.id.to_string() == *raw && row.kind == kind)
        })
    };
    let reason = find(Some(reason_id), "REASON");
    let grade = find(grade_id.as_ref(), "GRADE");
    let position = find(position_id.as_ref(), "POSITION");
    let (Some(reason), true, true) = (
        reason,
        grade_id.is_none() || grade.is_some(),
        position_id.is_none() || position.is_some(),
    ) else {
        return Err(ApiProblem::invalid(
            "발령 사유, 직급, 직책을 다시 선택하세요",
        ));
    };
    let before = HrAssignment {
        org_id: employee.org_id,
        org_name: employee.org_name,
        position: employee.position,
        grade: grade_of(latest.as_ref()),
    };
    let after = HrAssignment {
        org_id: org.id,
        org_name: org.name,
        position: position.map_or_else(|| before.position.clone(), |row| row.name.clone()),
        grade: grade.map_or_else(|| before.grade.clone(), |row| row.name.clone()),
    };
    let changed_fields: Vec<String> = [
        ("orgId", before.org_id != after.org_id),
        ("grade", before.grade != after.grade),
        ("position", before.position != after.position),
    ]
    .into_iter()
    .filter(|(_, changed)| *changed)
    .map(|(field, _)| field.to_owned())
    .collect();
    if changed_fields.is_empty() {
        return Err(ApiProblem::invalid(
            "변경할 조직, 직급 또는 직책을 선택하세요",
        ));
    }
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = employee
        .row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    sqlx::query_file!(
        "src/hr_register/sql/save/employee_update.sql",
        employee.id,
        after.org_id,
        after.position,
        next,
        OffsetDateTime::now_utc()
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let id = sqlx::query_file_scalar!(
        "src/hr_register/sql/save/appointment_insert.sql",
        employee.id,
        effective_date,
        reason.id,
        reason.name,
        json!(before),
        json!(after),
        actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(Change {
        id,
        subject_ids: vec![employee.id.to_string(), id.to_string()],
        changed_fields,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{HrRegisterCommand, HrRegisterQuery};

    fn fixture(path: &str) -> Value {
        let path = format!("{}/{path}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
    }

    fn issues(problem: &ax_kernel::ApiProblem) -> Value {
        problem
            .issues
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|issue| json!({ "path": issue["path"], "message": issue["message"] }))
            .collect()
    }

    /// `scripts/command-vectors.mjs hr-register`가 TS 호출 지점(route.ts:35, service.ts:326-328)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("../kernel/tests/fixtures/command-vectors/hr-register.json");
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0]["operation"], super::OPERATION);
        assert_eq!(operations[0]["rejectedVariants"], json!([]));
        let cases = operations[0]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 4);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let hashed = HrRegisterCommand::parse(&case["body"])
                .unwrap()
                .hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
    }

    /// `output/task-4.4/zod-vectors.ts`가 Node 24, Zod 4.6 `hrRegisterCommand.safeParse`로 잰 출력과 오류.
    #[test]
    fn command_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/hr-personnel-zod.json");
        let cases = fixture["hrRegister"].as_array().unwrap();
        assert!(cases.len() > 50);
        let mut passed = 0;
        for case in cases {
            let input = &case["input"];
            match HrRegisterCommand::parse(input) {
                Ok(command) => {
                    assert_eq!(
                        command::stringify(&command.hash_input()),
                        case["serialized"],
                        "{input}"
                    );
                    passed += 1;
                }
                Err(problem) => assert_eq!(issues(&problem), case["issues"], "{input}"),
            }
        }
        assert!(passed > 5);
    }

    /// 같은 도구가 `hrRegisterQuery.safeParse(검색 조건 객체)`로 잰 출력과 오류.
    #[test]
    fn query_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/hr-personnel-zod.json");
        let cases = fixture["hrRegisterQuery"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let input = case["input"].as_object().unwrap();
            let query: String = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(input.iter().map(|(k, v)| (k, v.as_str().unwrap())))
                .finish();
            match HrRegisterQuery::parse(Some(&query)) {
                Ok(parsed) => assert_eq!(
                    command::stringify(&serde_json::to_value(parsed).unwrap()),
                    case["serialized"],
                    "{query}"
                ),
                Err(problem) => assert_eq!(issues(&problem), case["issues"], "{query}"),
            }
        }
    }
}

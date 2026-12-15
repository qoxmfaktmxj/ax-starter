//! TS `packages/server/performance/service.ts` `readPerformance`, `writePerformance`와
//! `packages/contracts/performance.ts`의 `performanceCommand`.
//!
//! 쓰기는 공통 재인가 쓰기(`approvalWrite`, actor 잠금과 FOR SHARE 재조회)와 공통 `command()`다. operation은
//! `performance.<action>`이고 해시 입력은 safeParse 결과 전체다. 권한(`manages`, `requireGrant`)은 TS처럼
//! 본문 안에서, 대상 조회 뒤 `command()` 전에 본다.

use std::collections::HashSet;

use ax_auth::policy::{Field, can_read_field};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    time::business_date,
    validate::{Fields, expect_object, is_uuid},
    write,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    common::{can_write, not_object, parse_id},
    org_master::{iso, nullable_uuid, nullable_version, policy},
};

const ACTIONS: &[&str] = &["saveCycle", "assign", "submit", "finalize"];

// 평가 기준 한 줄. 이름과 설명은 trim한 값이다. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서
// 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = PerformanceCriterion)]
pub struct PerformanceCriterion {
    name: String,
    description: String,
}

// `performanceCommand.safeParse(body).data`. 필드 순서가 Zod 출력의 키 순서이고 그대로 직렬화한 값이 해시
// 입력이다. UUID는 원문 문자열이다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "action")]
#[schema(as = PerformanceCommand)]
pub enum PerformanceCommand {
    #[serde(rename = "saveCycle", rename_all = "camelCase")]
    SaveCycle {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: Option<String>,
        #[schema(minimum = 1)]
        row_version: Option<i64>,
        #[schema(format = Uuid)]
        org_id: String,
        title: String,
        #[schema(format = Date)]
        begins_on: String,
        #[schema(format = Date)]
        ends_on: String,
        criteria: Vec<PerformanceCriterion>,
    },
    #[serde(rename = "assign", rename_all = "camelCase")]
    Assign {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        cycle_id: String,
        #[schema(minimum = 1)]
        row_version: Option<i64>,
        employee_no: String,
        evaluator_no: String,
    },
    #[serde(rename = "submit", rename_all = "camelCase")]
    Submit {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        scores: Vec<i64>,
        feedback: String,
    },
    #[serde(rename = "finalize", rename_all = "camelCase")]
    Finalize {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

// PerformanceWorkspace(packages/contracts/performance.ts). 키 순서는 service.ts:155-165 반환 순서다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PerformanceWorkspace)]
pub struct PerformanceWorkspace {
    #[schema(format = Date)]
    today: String,
    organizations: Vec<PerformanceOrganization>,
    cycles: Vec<PerformanceCycle>,
    reviews: Vec<PerformanceReview>,
    assignments: Vec<PerformanceReview>,
    own_results: Vec<PerformanceReview>,
}

#[derive(Debug, Serialize, ToSchema)]
#[schema(as = PerformanceOrganization)]
pub struct PerformanceOrganization {
    id: Uuid,
    name: String,
}

// 기준은 저장한 jsonb 그대로다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PerformanceCycle)]
pub struct PerformanceCycle {
    id: Uuid,
    org_id: Uuid,
    title: String,
    #[schema(format = Date)]
    begins_on: String,
    #[schema(format = Date)]
    ends_on: String,
    #[schema(value_type = Vec<PerformanceCriterion>)]
    criteria: Value,
    row_version: i32,
    has_assignments: bool,
}

// 스냅샷과 결과는 저장한 jsonb 그대로다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PerformanceReview)]
pub struct PerformanceReview {
    id: Uuid,
    cycle_id: Uuid,
    row_version: i32,
    #[schema(value_type = String)]
    status: &'static str,
    #[schema(value_type = Object)]
    snapshot: Value,
    #[schema(value_type = Option<Object>)]
    result: Option<Value>,
}

// ---------- 본문 판정 ----------
//
// TS는 safeParse 오류 세부를 버리고 422 "기간, 평가 기준 또는 점수를 확인하세요."만 낸다(service.ts:191-192).
// 받는 값과 출력은 Zod와 같게 하고, 실패 메시지는 쓰이지 않는다.

/// `z.array(...).min(1).max(max)`.
fn list<'a>(
    f: &mut Fields<'_>,
    object: &'a Map<String, Value>,
    key: &str,
    max: usize,
) -> Option<&'a [Value]> {
    match object.get(key) {
        Some(Value::Array(items)) if (1..=max).contains(&items.len()) => Some(items),
        _ => {
            f.abort(key, "Invalid array");
            None
        }
    }
}

/// `criteria`: 기준 1-10개, 각 `z.strictObject({ name: trim 1-100, description: trim 1-300 })`.
fn criteria(f: &mut Fields<'_>, object: &Map<String, Value>) -> Option<Vec<PerformanceCriterion>> {
    let items = list(f, object, "criteria", 10)?;
    let mut out = Some(Vec::with_capacity(items.len()));
    for (index, item) in items.iter().enumerate() {
        let prefix = [Value::from("criteria"), Value::from(index)];
        let criterion = match item {
            Value::Object(inner) => {
                let mut h = Fields::new(inner);
                let name = h.trimmed("name", 1, 100);
                let description = h.trimmed("description", 1, 300);
                h.strict(&["name", "description"]);
                f.nest(&prefix, h);
                name.zip(description)
                    .map(|(name, description)| PerformanceCriterion { name, description })
            }
            other => {
                f.fail_path(prefix.to_vec(), not_object(Some(other)));
                None
            }
        };
        match (criterion, out.as_mut()) {
            (Some(criterion), Some(list)) => list.push(criterion),
            _ => out = None,
        }
    }
    out
}

/// `scores`: 1-10개, 각 `z.number().int().min(1).max(5)`. JS처럼 `4.0`도 정수 4다.
fn scores(f: &mut Fields<'_>, object: &Map<String, Value>) -> Option<Vec<i64>> {
    let items = list(f, object, "scores", 10)?;
    let mut out = Some(Vec::with_capacity(items.len()));
    for (index, item) in items.iter().enumerate() {
        let score = item
            .as_f64()
            .filter(|value| value.fract() == 0.0 && (1.0..=5.0).contains(value));
        match (score, out.as_mut()) {
            // 1-5 정수만 남는다.
            #[allow(clippy::cast_possible_truncation)]
            (Some(score), Some(list)) => list.push(score as i64),
            (Some(_), None) => {}
            (None, _) => {
                f.fail_path(
                    vec![Value::from("scores"), Value::from(index)],
                    "Invalid score",
                );
                out = None;
            }
        }
    }
    out
}

impl PerformanceCommand {
    /// `performanceCommand.safeParse(input)`. 실패하면 세부 없는 422다(service.ts:191-192).
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        Self::parse_fields(body)
            .map_err(|_| ApiProblem::invalid("기간, 평가 기준 또는 점수를 확인하세요."))
    }

    fn parse_fields(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        match object.get("action").and_then(Value::as_str) {
            Some("saveCycle") => {
                let request_id = f.uuid("requestId");
                let id = nullable_uuid(&mut f, "id", object.get("id"));
                let row_version = nullable_version(&mut f, "rowVersion", object.get("rowVersion"));
                let org_id = f.uuid("orgId");
                let title = f.trimmed("title", 1, 100);
                let begins_on = f.iso_date("beginsOn");
                let ends_on = f.iso_date("endsOn");
                let criteria = criteria(&mut f, object);
                f.strict(&[
                    "action",
                    "requestId",
                    "id",
                    "rowVersion",
                    "orgId",
                    "title",
                    "beginsOn",
                    "endsOn",
                    "criteria",
                ]);
                f.finish(|| {
                    Some(Self::SaveCycle {
                        request_id: request_id?,
                        id: id?,
                        row_version: row_version?,
                        org_id: org_id?,
                        title: title?,
                        begins_on: begins_on?,
                        ends_on: ends_on?,
                        criteria: criteria?,
                    })
                })
            }
            Some("assign") => {
                let request_id = f.uuid("requestId");
                let cycle_id = f.uuid("cycleId");
                let row_version = nullable_version(&mut f, "rowVersion", object.get("rowVersion"));
                let employee_no = f.trimmed("employeeNo", 1, 20);
                let evaluator_no = f.trimmed("evaluatorNo", 1, 20);
                f.strict(&[
                    "action",
                    "requestId",
                    "cycleId",
                    "rowVersion",
                    "employeeNo",
                    "evaluatorNo",
                ]);
                f.finish(|| {
                    Some(Self::Assign {
                        request_id: request_id?,
                        cycle_id: cycle_id?,
                        row_version: row_version?,
                        employee_no: employee_no?,
                        evaluator_no: evaluator_no?,
                    })
                })
            }
            Some("submit") => {
                let request_id = f.uuid("requestId");
                let id = f.uuid("id");
                let row_version = f.positive("rowVersion", None);
                let scores = scores(&mut f, object);
                let feedback = f.trimmed("feedback", 1, 1000);
                f.strict(&[
                    "action",
                    "requestId",
                    "id",
                    "rowVersion",
                    "scores",
                    "feedback",
                ]);
                f.finish(|| {
                    Some(Self::Submit {
                        request_id: request_id?,
                        id: id?,
                        row_version: row_version?,
                        scores: scores?,
                        feedback: feedback?,
                    })
                })
            }
            Some("finalize") => {
                let request_id = f.uuid("requestId");
                let id = f.uuid("id");
                let row_version = f.positive("rowVersion", None);
                f.strict(&["action", "requestId", "id", "rowVersion"]);
                f.finish(|| {
                    Some(Self::Finalize {
                        request_id: request_id?,
                        id: id?,
                        row_version: row_version?,
                    })
                })
            }
            _ => {
                f.abort(
                    "action",
                    format!("Invalid discriminator value: {ACTIONS:?}"),
                );
                f.finish(|| None)
            }
        }
    }

    /// 해시 입력 `data`(service.ts:193-209의 `command(..., data, ...)`).
    pub fn hash_input(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    fn request_id(&self) -> &str {
        match self {
            Self::SaveCycle { request_id, .. }
            | Self::Assign { request_id, .. }
            | Self::Submit { request_id, .. }
            | Self::Finalize { request_id, .. } => request_id,
        }
    }

    /// operation `"performance." + data.action`(service.ts:194).
    fn operation(&self) -> &'static str {
        match self {
            Self::SaveCycle { .. } => "performance.saveCycle",
            Self::Assign { .. } => "performance.assign",
            Self::Submit { .. } => "performance.submit",
            Self::Finalize { .. } => "performance.finalize",
        }
    }

    /// 성공 감사 changedFields(service.ts:261, :364, :426).
    fn changed_fields(&self) -> &'static [&'static str] {
        match self {
            Self::SaveCycle { .. } => &["cycle", "criteria"],
            Self::Assign { .. } => &["evaluator"],
            Self::Submit { .. } | Self::Finalize { .. } => &["status", "evaluation"],
        }
    }
}

// ---------- 권한 ----------

fn forbidden() -> ApiProblem {
    ApiProblem::forbidden("평가 업무 권한을 확인하세요.")
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("접근 범위에서 평가를 찾을 수 없습니다.")
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PERFORMANCE_CONFLICT")
}

/// service.ts:35-45 `manages`: 관리 권한, 요청 시점과 현재 역할 모두 평가 필드 읽기(쓰기면 쓰기도), 전사
/// 범위이거나 조직이 있는 조직 범위.
fn manages(session: &Actor, current: &Actor, write: bool) -> bool {
    write::has(session, current, Permission::PerformanceManage)
        && can_read_field(current, Field::Evaluation, false)
        && can_read_field(session, Field::Evaluation, false)
        && (!write
            || (can_write(current, Field::Evaluation) && can_write(session, Field::Evaluation)))
        && (current.data_scope == DataScope::All
            || (current.data_scope == DataScope::Org && current.org_id.is_some()))
}

/// service.ts:46-49 `manageOrg`. 조직 범위는 내 조직 id(DB 소문자)와 `org_id` 원문을 비교한다.
fn manage_org(session: &Actor, current: &Actor, org_id: &str) -> Result<(), ApiProblem> {
    if !manages(session, current, true) {
        return Err(forbidden());
    }
    if current.data_scope == DataScope::Org
        && current.org_id.map(|id| id.to_string()).as_deref() != Some(org_id)
    {
        return Err(missing());
    }
    Ok(())
}

/// 업무 날짜(앱 시계 `businessDate(new Date())`).
fn today() -> String {
    iso(business_date(OffsetDateTime::now_utc()))
}

// ---------- 조회 ----------

struct CycleRow {
    id: Uuid,
    org_id: Uuid,
    title: String,
    begins_on: String,
    ends_on: String,
    criteria: Value,
    row_version: i32,
}

struct ReviewRow {
    id: Uuid,
    cycle_id: Uuid,
    row_version: i32,
    snapshot: Value,
    result: Option<Value>,
    submitted: bool,
    finalized: bool,
}

impl ReviewRow {
    /// service.ts:51-64 `view`.
    fn view(self) -> PerformanceReview {
        PerformanceReview {
            id: self.id,
            cycle_id: self.cycle_id,
            row_version: self.row_version,
            status: if self.finalized {
                "finalized"
            } else if self.submitted {
                "submitted"
            } else {
                "assigned"
            },
            snapshot: self.snapshot,
            result: self.result,
        }
    }
}

/// TS `readPerformance`. `cycle`은 같은 이름의 첫 값이다(`params.get`). 민감 열람 감사를 쓰므로 기본 격리
/// 수준의 쓰기 트랜잭션이다.
pub async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<PerformanceWorkspace, ApiProblem> {
    let selected = form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .find(|(key, _)| key == "cycle")
        .map(|(_, value)| value.into_owned());
    if selected.as_deref().is_some_and(|value| !is_uuid(value)) {
        return Err(ApiProblem::invalid("평가 기간을 선택하세요."));
    }
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let manager = manages(session, &actor, false);
    let employee_id = if write::has(session, &actor, Permission::PerformanceSelf) {
        actor.employee_id
    } else {
        None
    };
    if !manager && employee_id.is_none() {
        return Err(forbidden());
    }
    let today = today();
    let org = if actor.data_scope == DataScope::Org && manager {
        actor.org_id
    } else {
        None
    };
    let organizations = if manager {
        sqlx::query_file_as!(
            PerformanceOrganization,
            "src/performance/sql/read/organizations.sql",
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
    } else {
        Vec::new()
    };
    let cycles = if manager {
        sqlx::query_file_as!(CycleRow, "src/performance/sql/read/cycles.sql", org)
            .fetch_all(&mut *tx)
            .await
            .map_err(|error| db_error(&error))?
    } else {
        Vec::new()
    };
    let reviews = match (&selected, manager) {
        (Some(cycle), true) => sqlx::query_file_as!(
            ReviewRow,
            "src/performance/sql/read/reviews.sql",
            parse_id(cycle)?,
            org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?,
        _ => Vec::new(),
    };
    let assignments = match (employee_id, actor.org_id) {
        (Some(employee), Some(own_org)) => sqlx::query_file_as!(
            ReviewRow,
            "src/performance/sql/read/assignments.sql",
            employee,
            own_org
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?,
        _ => Vec::new(),
    };
    let own_results = match employee_id {
        Some(employee) => {
            sqlx::query_file_as!(ReviewRow, "src/performance/sql/read/own.sql", employee)
                .fetch_all(&mut *tx)
                .await
                .map_err(|error| db_error(&error))?
        }
        None => Vec::new(),
    };
    let assigned: HashSet<Uuid> = if manager {
        sqlx::query_file_scalar!("src/performance/sql/read/assigned.sql", org)
            .fetch_all(&mut *tx)
            .await
            .map_err(|error| db_error(&error))?
            .into_iter()
            .collect()
    } else {
        HashSet::new()
    };
    let mut seen = HashSet::new();
    let viewed: Vec<String> = reviews
        .iter()
        .chain(&assignments)
        .chain(&own_results)
        .filter(|row| seen.insert(row.id))
        .map(|row| row.id.to_string())
        .collect();
    if !viewed.is_empty() {
        let mut event =
            AuditEvent::new(session, "performance.sensitive_read", AuditOutcome::Success);
        event.subject_ids = viewed;
        audit::write(&mut tx, event).await?;
    }
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(PerformanceWorkspace {
        today,
        organizations,
        cycles: cycles
            .into_iter()
            .map(|row| PerformanceCycle {
                has_assignments: assigned.contains(&row.id),
                id: row.id,
                org_id: row.org_id,
                title: row.title,
                begins_on: row.begins_on,
                ends_on: row.ends_on,
                criteria: row.criteria,
                row_version: row.row_version,
            })
            .collect(),
        reviews: reviews.into_iter().map(ReviewRow::view).collect(),
        assignments: assignments.into_iter().map(ReviewRow::view).collect(),
        own_results: own_results.into_iter().map(ReviewRow::view).collect(),
    })
}

// ---------- 쓰기 ----------

struct AssignCycle {
    id: Uuid,
    org_id: Uuid,
    title: String,
    begins_on: String,
    ends_on: String,
    criteria: Value,
}

struct LockedReview {
    id: Uuid,
    org_id: Uuid,
    evaluator_id: Uuid,
    snapshot: Value,
    result: Option<Value>,
    submitted: bool,
    finalized: bool,
    row_version: i32,
}

/// `command()` 전에 읽어 둔 대상.
enum Target {
    Cycle,
    Assign(AssignCycle),
    Review(LockedReview),
}

/// TS `writePerformance`. safeParse 422는 route가 먼저 낸다. 실패 감사(403/404 DENIED, 나머지 FAILED)는
/// 커널 `authorized_write`가 쓴다.
pub async fn change(
    pool: &PgPool,
    session: &Actor,
    input: PerformanceCommand,
) -> Result<Value, ApiProblem> {
    let operation = input.operation();
    let payload = input.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        operation,
        // TS 본문은 대상 종류마다 다른 권한을 본다(manages, requireGrant). 클로저 안에서 같은 순서로 본다.
        &[],
        |mut tx, current| async move {
            let target = match prepare(&mut tx, session, &current, &input).await {
                Ok(target) => target,
                Err(problem) => return (tx, Err(problem)),
            };
            let (current, input, payload) = (&current, &input, &payload);
            command::run(
                tx,
                current,
                operation,
                input.request_id(),
                payload,
                input.changed_fields(),
                |mut tx| async move {
                    let result = execute(&mut tx, input, target).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

/// service.ts:196-202, :265-273, :368-379. 권한과 대상 확인.
async fn prepare(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    input: &PerformanceCommand,
) -> Result<Target, ApiProblem> {
    match input {
        PerformanceCommand::SaveCycle { org_id, .. } => {
            manage_org(session, current, org_id)?;
            sqlx::query_file_scalar!(
                "src/performance/sql/save/organization.sql",
                parse_id(org_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(missing)?;
            Ok(Target::Cycle)
        }
        PerformanceCommand::Assign { cycle_id, .. } => {
            if !manages(session, current, true) {
                return Err(forbidden());
            }
            let cycle = sqlx::query_file_as!(
                AssignCycle,
                "src/performance/sql/save/assign_cycle.sql",
                parse_id(cycle_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(missing)?;
            manage_org(session, current, &cycle.org_id.to_string())?;
            Ok(Target::Assign(cycle))
        }
        PerformanceCommand::Submit { id, .. } | PerformanceCommand::Finalize { id, .. } => {
            let submit = matches!(input, PerformanceCommand::Submit { .. });
            if submit {
                write::require_grant(session, current, Permission::PerformanceSelf)?;
            } else if !manages(session, current, true) {
                return Err(forbidden());
            }
            let row = sqlx::query_file_as!(
                LockedReview,
                "src/performance/sql/save/review_lock.sql",
                parse_id(id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(missing)?;
            if submit {
                if current.employee_id != Some(row.evaluator_id)
                    || current.org_id != Some(row.org_id)
                {
                    return Err(missing());
                }
            } else {
                manage_org(session, current, &row.org_id.to_string())?;
            }
            Ok(Target::Review(row))
        }
    }
}

/// integer 열 한계를 넘으면 TS도 DB 오류(500)다.
fn next_version(version: i32) -> Result<i32, ApiProblem> {
    version.checked_add(1).ok_or_else(ApiProblem::internal)
}

/// `command()` 본문(service.ts:210-260, :281-363, :387-425).
async fn execute(
    tx: &mut Tx,
    input: &PerformanceCommand,
    target: Target,
) -> Result<Value, ApiProblem> {
    let id = match (input, target) {
        (
            PerformanceCommand::SaveCycle {
                id,
                row_version,
                org_id,
                title,
                begins_on,
                ends_on,
                criteria,
                ..
            },
            Target::Cycle,
        ) => {
            if begins_on > ends_on {
                return Err(ApiProblem::invalid("평가 종료일은 시작일 이후여야 합니다."));
            }
            let names: HashSet<String> = criteria.iter().map(|c| c.name.to_lowercase()).collect();
            if names.len() != criteria.len() {
                return Err(ApiProblem::invalid("평가 기준 이름은 중복할 수 없습니다."));
            }
            if id.is_none() != row_version.is_none() {
                return Err(ApiProblem::invalid("평가 기간 버전을 확인하세요."));
            }
            let org = parse_id(org_id)?;
            let criteria = json!(criteria);
            match (id, row_version) {
                (Some(id), Some(version)) => {
                    let cycle = sqlx::query_file!(
                        "src/performance/sql/save/cycle_lock.sql",
                        parse_id(id)?,
                        org
                    )
                    .fetch_optional(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?
                    .ok_or_else(missing)?;
                    if i64::from(cycle.row_version) != *version {
                        return Err(conflict("평가 기간이 변경되었습니다. 다시 조회하세요."));
                    }
                    let reviewed = sqlx::query_file_scalar!(
                        "src/performance/sql/save/cycle_reviewed.sql",
                        cycle.id
                    )
                    .fetch_one(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
                    if reviewed {
                        return Err(conflict(
                            "평가자가 배정된 기간은 기준을 변경할 수 없습니다.",
                        ));
                    }
                    sqlx::query_file!(
                        "src/performance/sql/save/update_cycle.sql",
                        cycle.id,
                        org,
                        title,
                        begins_on,
                        ends_on,
                        criteria,
                        next_version(cycle.row_version)?
                    )
                    .execute(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
                    cycle.id
                }
                _ => sqlx::query_file_scalar!(
                    "src/performance/sql/save/insert_cycle.sql",
                    org,
                    title,
                    begins_on,
                    ends_on,
                    criteria
                )
                .fetch_one(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?,
            }
        }
        (
            PerformanceCommand::Assign {
                row_version,
                employee_no,
                evaluator_no,
                ..
            },
            Target::Assign(cycle),
        ) => assign(tx, &cycle, *row_version, employee_no, evaluator_no).await?,
        (PerformanceCommand::Submit { row_version, .. }, Target::Review(row))
        | (PerformanceCommand::Finalize { row_version, .. }, Target::Review(row)) => {
            if i64::from(row.row_version) != *row_version || row.finalized {
                return Err(conflict("평가 상태가 변경되었습니다. 다시 조회하세요."));
            }
            let now = OffsetDateTime::now_utc();
            let next = next_version(row.row_version)?;
            if let PerformanceCommand::Submit {
                scores, feedback, ..
            } = input
            {
                let today = today();
                let date = |key: &str| row.snapshot.get(key).and_then(Value::as_str);
                if row.submitted
                    || date("beginsOn").is_some_and(|begins| today.as_str() < begins)
                    || date("endsOn").is_some_and(|ends| today.as_str() > ends)
                {
                    return Err(conflict("평가 기간 중 한 번만 결과를 제출할 수 있습니다."));
                }
                let count = row
                    .snapshot
                    .get("criteria")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .ok_or_else(ApiProblem::internal)?;
                if scores.len() != count {
                    return Err(ApiProblem::invalid("모든 평가 기준의 점수를 입력하세요."));
                }
                let result = json!({ "scores": scores, "feedback": feedback });
                sqlx::query_file!(
                    "src/performance/sql/save/submit.sql",
                    row.id,
                    result,
                    now,
                    next
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
            } else {
                if !row.submitted || row.result.as_ref().is_none_or(Value::is_null) {
                    return Err(conflict("평가자가 제출한 결과만 확정할 수 있습니다."));
                }
                sqlx::query_file!("src/performance/sql/save/finalize.sql", row.id, now, next)
                    .execute(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
            }
            row.id
        }
        _ => return Err(ApiProblem::internal()),
    };
    Ok(json!({ "id": id }))
}

struct Person {
    id: Uuid,
    name: String,
    employee_no: String,
}

/// service.ts:169-188 `findEmployee`.
async fn find_employee(tx: &mut Tx, org_id: Uuid, number: &str) -> Result<Person, ApiProblem> {
    sqlx::query_file_as!(
        Person,
        "src/performance/sql/save/employee.sql",
        org_id,
        number
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::not_found("평가 조직의 활성 사원을 확인하세요."))
}

/// service.ts:281-363 배정.
async fn assign(
    tx: &mut Tx,
    cycle: &AssignCycle,
    row_version: Option<i64>,
    employee_no: &str,
    evaluator_no: &str,
) -> Result<Uuid, ApiProblem> {
    if today() > cycle.ends_on {
        return Err(conflict("종료된 평가 기간에 배정할 수 없습니다."));
    }
    if employee_no == evaluator_no {
        return Err(ApiProblem::invalid("대상 사원과 평가자는 달라야 합니다."));
    }
    let employee = find_employee(tx, cycle.org_id, employee_no).await?;
    let evaluator = find_employee(tx, cycle.org_id, evaluator_no).await?;
    let roles = sqlx::query_file_scalar!(
        "src/performance/sql/save/evaluator_roles.sql",
        evaluator.id,
        cycle.org_id
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if !roles
        .iter()
        .any(|role| policy(role).contains(&Permission::PerformanceSelf))
    {
        return Err(ApiProblem::invalid(
            "평가 권한이 있는 활성 계정을 평가자로 지정하세요.",
        ));
    }
    let existing = sqlx::query_file!(
        "src/performance/sql/save/existing_review.sql",
        cycle.id,
        employee.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if existing.as_ref().map(|row| i64::from(row.row_version)) != row_version
        || existing.as_ref().is_some_and(|row| row.submitted)
    {
        return Err(conflict(
            "평가 배정 상태가 바뀌었거나 이미 결과를 제출했습니다.",
        ));
    }
    let snapshot = json!({
        "title": cycle.title,
        "beginsOn": cycle.begins_on,
        "endsOn": cycle.ends_on,
        "criteria": cycle.criteria,
        "employeeNo": employee.employee_no,
        "employeeName": employee.name,
        "evaluatorNo": evaluator.employee_no,
        "evaluatorName": evaluator.name,
    });
    match existing {
        Some(row) => {
            sqlx::query_file!(
                "src/performance/sql/save/reassign.sql",
                row.id,
                evaluator.id,
                snapshot,
                next_version(row.row_version)?
            )
            .execute(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(row.id)
        }
        None => sqlx::query_file_scalar!(
            "src/performance/sql/save/insert_review.sql",
            cycle.id,
            cycle.org_id,
            employee.id,
            evaluator.id,
            snapshot
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|error| db_error(&error)),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::PerformanceCommand;

    fn fixture(path: &str) -> Value {
        let path = format!("{}/{path}", env!("CARGO_MANIFEST_DIR"));
        serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
    }

    /// `scripts/command-vectors.mjs performance`이 TS 호출 지점(service.ts:191-209)에서 채집한
    /// JSON.stringify 문자열과 sha256을 operation마다 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("../kernel/tests/fixtures/command-vectors/performance.json");
        let operations = fixture["operations"].as_array().unwrap();
        let expected = [
            ("performance.saveCycle", 4),
            ("performance.assign", 2),
            ("performance.submit", 2),
            ("performance.finalize", 1),
        ];
        assert_eq!(operations.len(), expected.len());
        for (operation, (name, count)) in operations.iter().zip(expected) {
            assert_eq!(operation["operation"], name);
            assert_eq!(operation["rejectedVariants"], json!([]));
            let cases = operation["cases"].as_array().unwrap();
            assert_eq!(cases.len(), count, "{name}");
            for case in cases {
                let case_name = case["name"].as_str().unwrap();
                let command = PerformanceCommand::parse(&case["body"]).unwrap();
                assert_eq!(command.operation(), name, "{case_name}");
                let hashed = command.hash_input();
                assert_eq!(
                    command::stringify(&hashed),
                    case["serialized"],
                    "{case_name}"
                );
                assert_eq!(command::digest(&hashed), case["sha256"], "{case_name}");
            }
        }
    }

    /// `output/task-4.5/zod-vectors.ts`가 Node 24, Zod 4.6 `performanceCommand.safeParse`로 잰 판정과 출력.
    /// TS는 오류 세부를 버리므로(service.ts:191-192) 실패는 같은 422 문구인지만 본다.
    #[test]
    fn command_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/recruiting-performance-zod.json");
        let cases = fixture["performance"].as_array().unwrap();
        assert!(cases.len() > 70);
        let mut passed = 0;
        for case in cases {
            let input = &case["input"];
            match (PerformanceCommand::parse(input), case.get("serialized")) {
                (Ok(command), Some(serialized)) => {
                    assert_eq!(
                        command::stringify(&command.hash_input()),
                        *serialized,
                        "{input}"
                    );
                    passed += 1;
                }
                (Err(problem), None) => {
                    assert_eq!(
                        problem.message, "기간, 평가 기준 또는 점수를 확인하세요.",
                        "{input}"
                    );
                    assert!(problem.issues.is_none(), "{input}");
                }
                (outcome, _) => panic!("{input}: {outcome:?}"),
            }
        }
        assert!(passed > 15);
    }
}

//! TS `packages/server/projects/service.ts`의 `projectsWorkspace`(조회)와 `applyProjectCommand`(명령).

use std::collections::BTreeSet;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    time::business_date,
    version, write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use super::dto::{Action, ProjectCommand, ProjectQuery, TaskStatus};

/// service.ts:26.
fn missing() -> ApiProblem {
    ApiProblem::not_found("프로젝트, 작업 또는 사원을 찾을 수 없습니다.")
}

/// service.ts:27-28.
fn conflict() -> ApiProblem {
    ApiProblem::conflict(
        "작업 상태가 변경됐습니다. 다시 조회하세요.",
        "VERSION_CONFLICT",
    )
}

fn policy(role_code: &str) -> BTreeSet<Permission> {
    ax_auth::policy::for_role(role_code).permissions
}

/// Zod가 검사한 UUID 문자열. 대소문자와 상관없이 같은 값이다(TS도 SQL에서 uuid로 비교한다).
fn id(value: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(value).map_err(|_| missing())
}

/// service.ts:30-51 `scope`의 결과.
struct Access {
    all: bool,
    org_id: Option<Uuid>,
}

impl Access {
    /// TS `!access.all && orgId !== access.orgId`. 조직 ID는 문자열로 비교한다(대문자는 다른 조직).
    fn foreign(&self, org_id: &str) -> bool {
        !self.all && self.org_id.map(|id| id.to_string()).as_deref() != Some(org_id)
    }
}

/// service.ts:30-51. `session`은 요청 시점 Actor, `current`는 재조회한 현재 계정이다.
fn scope(session: &Actor, current: &Actor) -> Result<Access, ApiProblem> {
    write::require_grant(session, current, Permission::ProjectsManage)?;
    if session.data_scope == DataScope::All && current.data_scope == DataScope::All {
        return Ok(Access {
            all: true,
            org_id: current.org_id,
        });
    }
    if session.data_scope == DataScope::Org
        && current.data_scope == DataScope::Org
        && current.org_id.is_some()
        && session.org_id == current.org_id
    {
        return Ok(Access {
            all: false,
            org_id: current.org_id,
        });
    }
    Err(ApiProblem::forbidden(
        "프로젝트를 처리할 조직 권한이 필요합니다.",
    ))
}

// ---------- 조회 ----------

// `packages/contracts/projects.ts` `ProjectsWorkspace`. OpenAPI 계약에 설명이 들어가지 않도록
// 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ProjectsWorkspace)]
pub(super) struct Workspace {
    org_id: Option<String>,
    organizations: Vec<Organization>,
    employees: Vec<Employee>,
    projects: Vec<Summary>,
    has_next: bool,
    detail: Option<Detail>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ProjectOrganization)]
struct Organization {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ProjectEmployee)]
struct Employee {
    id: Uuid,
    name: String,
    employee_no: String,
}

// `ProjectSummary`.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ProjectSummary)]
struct Summary {
    id: Uuid,
    title: String,
    owner: String,
    budget: String,
    actual_cost: String,
    minutes: i64,
    tasks: i64,
    completed: i64,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ProjectDetail)]
struct Detail {
    project: Summary,
    tasks: Vec<Task>,
    time: Vec<Time>,
}

// `ProjectTask`.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ProjectTask)]
struct Task {
    id: Uuid,
    title: String,
    owner: String,
    status: String,
    row_version: i32,
    actual_cost: String,
    minutes: i64,
}

// `ProjectTime`.
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ProjectTime)]
struct Time {
    id: Uuid,
    date: String,
    task_id: Uuid,
    employee: String,
    minutes: i32,
    hourly_rate: String,
    cost: String,
}

/// `projectsWorkspace`: REPEATABLE READ 트랜잭션에서 계정 재확인(잠금 없음), 범위, 조회 조건 순서로 본다.
pub(super) async fn workspace(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<Workspace, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    // approvals/service.ts:62-79 `approvalActor(tx, ctx)`.
    let current = write::approval_actor(&mut tx, session, policy).await?;
    let access = scope(session, &current)?;
    let query = ProjectQuery::parse(query)?;
    let workspace = read(&mut tx, &access, query).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(workspace)
}

async fn read(tx: &mut Tx, access: &Access, query: ProjectQuery) -> Result<Workspace, ApiProblem> {
    if query
        .org_id
        .as_deref()
        .is_some_and(|requested| access.foreign(requested))
    {
        return Err(missing());
    }
    let organizations = sqlx::query_file_as!(
        Organization,
        "src/projects/sql/workspace/organizations.sql",
        access.org_id.filter(|_| !access.all)
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let org_id = query
        .org_id
        .or_else(|| access.org_id.map(|id| id.to_string()))
        .or_else(|| organizations.first().map(|org| org.id.to_string()));
    let Some(org_id) = org_id else {
        return Ok(Workspace {
            org_id: None,
            organizations,
            employees: Vec::new(),
            projects: Vec::new(),
            has_next: false,
            detail: None,
        });
    };
    if !organizations.iter().any(|org| org.id.to_string() == org_id) {
        return Err(missing());
    }
    let org = id(&org_id)?;
    let mut projects = summaries(tx, org, None, Some(31), (query.page - 1) * 30).await?;
    let detail = match query.project_id {
        Some(project_id) => {
            let project = summaries(tx, org, Some(id(&project_id)?), None, 0)
                .await?
                .into_iter()
                .next()
                .ok_or_else(missing)?;
            Some(detail(tx, project).await?)
        }
        None => None,
    };
    let employees = sqlx::query_file_as!(Employee, "src/projects/sql/workspace/employees.sql", org)
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let has_next = projects.len() > 30;
    projects.truncate(30);
    Ok(Workspace {
        org_id: Some(org_id),
        organizations,
        employees,
        projects,
        has_next,
        detail,
    })
}

async fn summaries(
    tx: &mut Tx,
    org: Uuid,
    project: Option<Uuid>,
    limit: Option<i64>,
    offset: i64,
) -> Result<Vec<Summary>, ApiProblem> {
    sqlx::query_file_as!(
        Summary,
        "src/projects/sql/workspace/summaries.sql",
        org,
        project,
        limit,
        offset
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))
}

async fn detail(tx: &mut Tx, project: Summary) -> Result<Detail, ApiProblem> {
    let tasks = sqlx::query_file_as!(Task, "src/projects/sql/workspace/tasks.sql", project.id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let time = sqlx::query_file_as!(Time, "src/projects/sql/workspace/time.sql", project.id)
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    Ok(Detail {
        project,
        tasks,
        time,
    })
}

// ---------- 명령 ----------

/// `applyProjectCommand`: `approvalWrite`(actor 잠금, 재조회, 실패 감사) 안에서 범위, 조직,
/// 멱등 `command()` 순서로 본다. 본문 Zod 검사는 호출 측이 쓰기 전에 끝냈다.
pub(super) async fn apply(
    pool: &PgPool,
    session: &Actor,
    input: ProjectCommand,
) -> Result<Value, ApiProblem> {
    let operation = input.operation();
    let payload = input.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        operation,
        // TS 본문은 scope()에서 requireGrant를 맨 먼저 부른다(service.ts:30-31).
        &[Permission::ProjectsManage],
        |tx, current| async move {
            let access = match scope(session, &current) {
                Ok(access) => access,
                Err(problem) => return (tx, Err(problem)),
            };
            if access.foreign(&input.org_id) {
                return (tx, Err(missing()));
            }
            let (current, input) = (&current, &input);
            command::run(
                tx,
                current,
                operation,
                &input.request_id,
                &payload,
                input.changed_fields(),
                |mut tx| async move {
                    let result = execute(&mut tx, current, &input.org_id, &input.action).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn execute(
    tx: &mut Tx,
    current: &Actor,
    org_id: &str,
    action: &Action,
) -> Result<Value, ApiProblem> {
    let org = id(org_id)?;
    match action {
        Action::Project {
            title,
            owner_id,
            budget,
        } => {
            let owner = id(owner_id)?;
            require_employee(tx, org, owner).await?;
            let project = sqlx::query_file_scalar!(
                "src/projects/sql/command/project_insert.sql",
                org,
                title,
                owner,
                budget,
                current.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": project }))
        }
        Action::Task {
            project_id,
            title,
            owner_id,
        } => {
            let project = sqlx::query_file_scalar!(
                "src/projects/sql/command/project.sql",
                org,
                id(project_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(missing)?;
            let owner = id(owner_id)?;
            require_employee(tx, org, owner).await?;
            let task = sqlx::query_file_scalar!(
                "src/projects/sql/command/task_insert.sql",
                project,
                title,
                owner,
                current.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": task }))
        }
        Action::Status {
            task_id,
            row_version,
            status,
        } => {
            let task = lock_task(tx, org, task_id).await?;
            let expected = i32::try_from(*row_version).map_err(|_| conflict())?;
            version::check(task.row_version, expected).map_err(|_| conflict())?;
            let from = match status {
                TaskStatus::Doing => "TODO",
                TaskStatus::Done => "DOING",
            };
            if task.status != from {
                return Err(conflict());
            }
            // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
            let next_version = task
                .row_version
                .checked_add(1)
                .ok_or_else(ApiProblem::internal)?;
            sqlx::query_file!(
                "src/projects/sql/command/task_update.sql",
                task.id,
                status.as_str(),
                next_version
            )
            .execute(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": task.id }))
        }
        Action::Time {
            task_id,
            employee_id,
            date,
            minutes,
            hourly_rate,
        } => {
            let task = lock_task(tx, org, task_id).await?;
            if task.status != "DOING" {
                return Err(conflict());
            }
            // TS `input.date > businessDate(new Date())`: 서버 시계의 업무 기준 날짜와 문자열로 비교한다.
            if date.as_str() > today().as_str() {
                return Err(ApiProblem::invalid("투입일은 오늘까지 선택할 수 있습니다."));
            }
            let employee = id(employee_id)?;
            require_employee(tx, org, employee).await?;
            // Zod가 분은 1..=1440, 단가는 15자리 이하 숫자로 제한했다.
            let minutes = i32::try_from(*minutes).map_err(|_| ApiProblem::internal())?;
            let rate: u64 = hourly_rate.parse().map_err(|_| ApiProblem::internal())?;
            // TS `(BigInt(hourlyRate) * BigInt(minutes) + 30n) / 60n`.
            let cost =
                ((u128::from(rate) * u128::from(minutes.unsigned_abs()) + 30) / 60).to_string();
            let time = sqlx::query_file_scalar!(
                "src/projects/sql/command/time_insert.sql",
                task.id,
                employee,
                date,
                minutes,
                hourly_rate,
                cost,
                current.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": time }))
        }
    }
}

/// service.ts:53-60 `requireEmployee`.
async fn require_employee(tx: &mut Tx, org: Uuid, employee: Uuid) -> Result<(), ApiProblem> {
    sqlx::query_file_scalar!("src/projects/sql/command/employee.sql", org, employee)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .map(|_| ())
        .ok_or_else(missing)
}

struct LockedTask {
    id: Uuid,
    status: String,
    row_version: i32,
}

/// service.ts:244-253: 조직의 작업을 FOR UPDATE로 잠근다. 없으면 404.
async fn lock_task(tx: &mut Tx, org: Uuid, task_id: &str) -> Result<LockedTask, ApiProblem> {
    sqlx::query_file_as!(
        LockedTask,
        "src/projects/sql/command/task_lock.sql",
        org,
        id(task_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(missing)
}

/// 업무 기준 시간대(Asia/Seoul)의 오늘(`YYYY-MM-DD`). TS `businessDate(new Date())`.
fn today() -> String {
    let date = business_date(OffsetDateTime::now_utc());
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

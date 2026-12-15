//! 조직도 조회, 개편안 조회와 변경. TS `packages/server/org-master/reorganization.ts:98-557`.
//!
//! TS처럼 부서와 사원 ID는 DB의 소문자 UUID 문자열로, 변경 항목의 ID는 요청 원문으로 비교한다.
//! 날짜는 `YYYY-MM-DD` 문자열로 비교한다.

use std::collections::HashMap;

use ax_kernel::{
    ApiProblem,
    actor::{Actor, Permission},
    command,
    db::{Tx, db_error},
    validate::{Fields, expect_object},
    write,
};
use ax_rules::reorganization::{
    self as rules, Change, ChartNode, DiffRow, Linked, OrgSnapshot, OrgState, OrgUnit,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::lock_hierarchy;
use crate::org_master::{
    code, nullable_uuid, nullable_version, parse_query, policy, require_org_master, today,
};

const INVALID: &str = "조직개편안 입력값을 확인하세요.";

pub(super) fn missing() -> ApiProblem {
    ApiProblem::not_found("조직개편안을 찾을 수 없습니다.")
}

// `ReorganizationStatus`. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
#[schema(as = ReorganizationStatus)]
pub enum PlanStatus {
    Draft,
    Confirmed,
    Applied,
    Cancelled,
    Failed,
}

impl PlanStatus {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Draft => "DRAFT",
            Self::Confirmed => "CONFIRMED",
            Self::Applied => "APPLIED",
            Self::Cancelled => "CANCELLED",
            Self::Failed => "FAILED",
        }
    }

    /// `hr_reorganization_status` 열 값.
    pub(super) fn parse(text: &str) -> Result<Self, ApiProblem> {
        match text {
            "DRAFT" => Ok(Self::Draft),
            "CONFIRMED" => Ok(Self::Confirmed),
            "APPLIED" => Ok(Self::Applied),
            "CANCELLED" => Ok(Self::Cancelled),
            "FAILED" => Ok(Self::Failed),
            _ => Err(ApiProblem::internal()),
        }
    }
}

/// 변경 항목까지 읽은 개편안. TS `Plan`(reorganization.ts:68-79).
pub(super) struct StoredPlan {
    pub(super) id: Uuid,
    pub(super) title: String,
    pub(super) effective_on: String,
    pub(super) status: PlanStatus,
    pub(super) reason_id: Option<Uuid>,
    pub(super) row_version: i32,
    pub(super) failure: Option<String>,
    pub(super) confirmed_by: Option<Uuid>,
    pub(super) changes: Vec<Change>,
    pub(super) snapshots: HashMap<String, OrgSnapshot>,
}

/// `loadPlans`의 조건. 비워 둔 조건은 보지 않는다.
#[derive(Default)]
pub(super) struct Filter<'a> {
    pub(super) id: Option<Uuid>,
    pub(super) status: Option<PlanStatus>,
    /// 효력일이 이 날짜보다 뒤.
    pub(super) after: Option<&'a str>,
    /// 효력일이 이 날짜까지.
    pub(super) until: Option<&'a str>,
}

/// TS `loadPlans`: 효력일, 확정 시각, 작성 시각 순서의 개편안과 순번 순 변경 항목, 적용 때 저장한 부서
/// 변경 전 값(부서 ID별, 같은 부서는 뒤 항목 값).
pub(super) async fn load_plans(
    tx: &mut Tx,
    filter: Filter<'_>,
) -> Result<Vec<StoredPlan>, ApiProblem> {
    let rows = sqlx::query_file!(
        "src/reorganization/sql/plans/load.sql",
        filter.id,
        filter.status.map(PlanStatus::as_str),
        filter.after,
        filter.until
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<Uuid> = rows.iter().map(|row| row.id).collect();
    let lines = sqlx::query_file!("src/reorganization/sql/plans/changes.sql", &ids)
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let mut plans = Vec::with_capacity(rows.len());
    for row in rows {
        let mut changes = Vec::new();
        let mut snapshots = HashMap::new();
        for line in lines.iter().filter(|line| line.plan_id == row.id) {
            let change: Change = decode(line.change.clone())?;
            if let Some(before) = line.before_unit.clone().filter(|value| !value.is_null()) {
                snapshots.insert(change.org_id().to_owned(), decode(before)?);
            }
            changes.push(change);
        }
        plans.push(StoredPlan {
            id: row.id,
            title: row.title,
            effective_on: row.effective_on,
            status: PlanStatus::parse(&row.status)?,
            reason_id: row.reason_id,
            row_version: row.row_version,
            failure: row.failure,
            confirmed_by: row.confirmed_by,
            changes,
            snapshots,
        });
    }
    Ok(plans)
}

/// 저장한 JSON(변경 항목, 부서 변경 전 값). TS가 넣은 모양이 아니면 500이다.
fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, ApiProblem> {
    serde_json::from_value(value).map_err(|_| ApiProblem::internal())
}

/// 현재 원장. TS `Population`(reorganization.ts:80-86, 140-193).
pub(super) struct Population {
    pub(super) state: OrgState,
    hired: HashMap<String, String>,
    retired: HashMap<String, Option<String>>,
    pub(super) labels: HashMap<String, String>,
    pub(super) linked: Linked,
}

pub(super) async fn population(tx: &mut Tx) -> Result<Population, ApiProblem> {
    let units = sqlx::query_file!("src/reorganization/sql/population/units.sql")
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let people = sqlx::query_file!("src/reorganization/sql/population/people.sql")
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let accounts = sqlx::query_file!("src/reorganization/sql/population/accounts.sql")
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let state = OrgState::new(
        units.into_iter().map(|unit| OrgUnit {
            id: unit.id,
            code: unit.code,
            name: unit.name,
            parent_id: unit.parent_id,
            closed_on: unit.closed_on,
            manager_id: unit.manager_id,
        }),
        people
            .iter()
            .map(|person| (person.id.clone(), person.org_id.clone())),
    );
    let mut linked = Linked::default();
    for account in accounts {
        linked.employees.extend(account.employee_id);
        linked.orgs.extend(account.org_id);
    }
    Ok(Population {
        state,
        hired: people
            .iter()
            .map(|person| (person.id.clone(), person.hire_date.clone()))
            .collect(),
        retired: people
            .iter()
            .map(|person| (person.id.clone(), person.retired_on.clone()))
            .collect(),
        labels: people
            .iter()
            .map(|person| {
                (
                    person.id.clone(),
                    format!("{} {}", person.employee_no, person.name),
                )
            })
            .collect(),
        linked,
    })
}

/// TS `on`: 기준일에 재직하는 사원만 남긴다. 폐지 검증(`hired_only = false`)은 입사 예정자도 포함한다.
pub(super) fn on(pop: &Population, state: &OrgState, day: &str, hired_only: bool) -> OrgState {
    OrgState {
        units: state.units.clone(),
        members: state
            .members
            .iter()
            .filter(|(id, _)| {
                let retired = pop.retired.get(*id).and_then(Option::as_deref);
                retired.is_none_or(|retired| retired >= day)
                    && (!hired_only || pop.hired.get(*id).map_or(day, String::as_str) <= day)
            })
            .map(|(id, org)| (id.clone(), org.clone()))
            .collect(),
    }
}

/// TS `stateAt`: 기준일 조직. 과거면 기준일 뒤 발령과 적용한 개편안을 되돌리고, 기준일까지의 예약을 적용한다.
async fn state_at(
    tx: &mut Tx,
    pop: &Population,
    as_of: &str,
    today: &str,
) -> Result<OrgState, ApiProblem> {
    let mut state = pop.state.clone();
    if as_of < today {
        let reversed = sqlx::query_file!("src/reorganization/sql/population/reversed.sql", as_of)
            .fetch_all(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
        for row in reversed {
            if let Some(org) = state.members.get_mut(&row.employee_id) {
                *org = row.org_id.unwrap_or_default();
            }
        }
        let applied = load_plans(
            tx,
            Filter {
                status: Some(PlanStatus::Applied),
                after: Some(as_of),
                ..Filter::default()
            },
        )
        .await?;
        for plan in applied.iter().rev() {
            state = rules::revert_plan(&state, &plan.changes, |id| plan.snapshots.get(id));
        }
    }
    let pending = load_plans(
        tx,
        Filter {
            status: Some(PlanStatus::Confirmed),
            until: Some(as_of),
            ..Filter::default()
        },
    )
    .await?;
    for plan in &pending {
        state = rules::apply_plan(&state, &plan.changes, &plan.effective_on);
    }
    Ok(on(pop, &state, as_of, true))
}

pub(super) struct Timeline {
    pub(super) issues: Vec<String>,
    pub(super) conflicts: Vec<String>,
    before: OrgState,
    after: OrgState,
}

/// TS `timeline`: 예약된 개편안을 효력일 순서로 다시 적용해 후보안(`candidate`)과 이후 예약을 함께 검증한다.
/// 취소 검사는 `removed`를 빼고 남은 예약만 다시 검증한다.
pub(super) async fn timeline(
    tx: &mut Tx,
    pop: &Population,
    candidate: Option<&StoredPlan>,
    removed: Option<&StoredPlan>,
) -> Result<Timeline, ApiProblem> {
    let others: Vec<StoredPlan> = load_plans(
        tx,
        Filter {
            status: Some(PlanStatus::Confirmed),
            ..Filter::default()
        },
    )
    .await?
    .into_iter()
    .filter(|plan| {
        Some(plan.id) != candidate.map(|c| c.id) && Some(plan.id) != removed.map(|r| r.id)
    })
    .collect();
    let pivot = candidate.or(removed);
    let mut ordered: Vec<(&StoredPlan, bool)> = others.iter().map(|plan| (plan, false)).collect();
    if let Some(candidate) = candidate {
        let at = others
            .iter()
            .filter(|plan| plan.effective_on <= candidate.effective_on)
            .count();
        ordered.insert(at, (candidate, true));
    }
    let mut issues = Vec::new();
    let mut conflicts = Vec::new();
    let mut prints = Vec::with_capacity(ordered.len());
    let mut state = pop.state.clone();
    let mut before = state.clone();
    let mut after = state.clone();
    for (plan, is_candidate) in ordered {
        let current = on(pop, &state, &plan.effective_on, false);
        let own = rules::validate_plan(&current, &plan.changes, &pop.linked, &pop.labels);
        prints.push((
            plan,
            is_candidate,
            rules::footprint(&current, &plan.changes),
        ));
        if is_candidate {
            issues.extend(own);
            before = current.clone();
        } else if !own.is_empty() && pivot.is_some_and(|p| plan.effective_on >= p.effective_on) {
            conflicts.push(format!(
                "이후 예약한 개편안과 맞지 않습니다: {}",
                plan.title
            ));
        }
        state = rules::apply_plan(&current, &plan.changes, &plan.effective_on);
        if is_candidate {
            after = state.clone();
        }
    }
    if let Some((_, _, mine)) = prints.iter().find(|(_, is_candidate, _)| *is_candidate) {
        for (plan, is_candidate, print) in &prints {
            if !is_candidate && rules::overlaps(mine, print) {
                conflicts.push(format!(
                    "같은 부서나 사원을 바꾸는 다른 예약 개편안이 있습니다: {}",
                    plan.title
                ));
            }
        }
    }
    Ok(Timeline {
        issues,
        conflicts,
        before,
        after,
    })
}

// `OrgChart`, `OrgChartMember`(contracts/reorganization.ts). OpenAPI 계약에 설명이 들어가지 않도록 스키마
// 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct OrgChart {
    #[schema(format = Date)]
    today: String,
    #[schema(format = Date)]
    as_of: String,
    departments: Vec<ChartNode>,
    members: Vec<ChartMember>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrgChartMember)]
pub struct ChartMember {
    #[schema(format = Uuid)]
    id: String,
    employee_no: String,
    name: String,
    #[schema(format = Uuid)]
    org_id: String,
}

// `ReorganizationSummary`, `ReorganizationDetail`, `ReorganizationDirectory`.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ReorganizationSummary)]
pub struct Summary {
    id: Uuid,
    title: String,
    #[schema(format = Date)]
    effective_on: String,
    status: PlanStatus,
    change_count: i32,
    failure: Option<String>,
    row_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ReorganizationDetail)]
pub struct Detail {
    id: Uuid,
    title: String,
    #[schema(format = Date)]
    effective_on: String,
    status: PlanStatus,
    change_count: usize,
    failure: Option<String>,
    row_version: i32,
    reason_id: Option<Uuid>,
    changes: Vec<Change>,
    diff: Vec<DiffRow>,
    issues: Vec<String>,
    before: Vec<ChartNode>,
    after: Vec<ChartNode>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ReorganizationReason)]
pub struct Reason {
    id: Uuid,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = ReorganizationDirectory)]
pub struct Directory {
    #[schema(format = Date)]
    today: String,
    plans: Vec<Summary>,
    reasons: Vec<Reason>,
    selected: Option<Detail>,
}

/// 읽기 전용 REPEATABLE READ 트랜잭션에서 계정을 잠그지 않고 다시 읽고 전사 조직 기준 권한을 본다
/// (TS `db.transaction(..., { accessMode: "read only", isolationLevel: "repeatable read" })`).
async fn begin_read(pool: &PgPool, session: &Actor) -> Result<Tx, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, session, policy).await?;
    require_org_master(session, &current)?;
    Ok(tx)
}

/// TS `readOrgChart`: 조회 조건 422(계정 확인 전, 법인 조회와 같은 스키마와 문구), 기준일 조직도, 부서를
/// 고르면 그 부서의 사원(사번 `localeCompare` 순).
pub async fn chart(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<OrgChart, ApiProblem> {
    let (as_of, org_id) = parse_query(query)?;
    let mut tx = begin_read(pool, session).await?;
    let (_, today) = today(&mut tx).await?;
    let as_of = as_of.unwrap_or_else(|| today.clone());
    let pop = population(&mut tx).await?;
    let state = state_at(&mut tx, &pop, &as_of, &today).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let mut members: Vec<ChartMember> = match &org_id {
        Some(org) => state
            .members
            .iter()
            .filter(|(_, member_org)| *member_org == org)
            .map(|(id, member_org)| {
                // TS `(labels.get(id) ?? "").split(" ")`: 첫 칸이 사번, 나머지가 이름이다.
                let label = pop.labels.get(id).map_or("", String::as_str);
                let (employee_no, name) = label.split_once(' ').unwrap_or((label, ""));
                ChartMember {
                    id: id.clone(),
                    employee_no: employee_no.to_owned(),
                    name: name.to_owned(),
                    org_id: member_org.clone(),
                }
            })
            .collect(),
        None => Vec::new(),
    };
    members.sort_by(|a, b| rules::locale_compare(&a.employee_no, &b.employee_no));
    Ok(OrgChart {
        today,
        departments: rules::chart_nodes(&state),
        as_of,
        members,
    })
}

/// `z.strictObject({ id: z.uuid().optional() }).safeParse(Object.fromEntries(searchParams))`.
/// 같은 이름이 여러 번 오면 마지막 값을 쓴다.
fn parse_plan_query(query: Option<&str>) -> Result<Option<String>, ApiProblem> {
    let object: Map<String, Value> = form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
        .collect();
    let mut f = Fields::new(&object);
    let id = f.optional_uuid("id");
    f.strict(&["id"]);
    f.finish(|| id)
        .map_err(|_| ApiProblem::invalid("조직개편안을 다시 선택하세요."))
}

pub(super) fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

/// TS `readReorganizations`: 조회 조건 422(계정 확인 전), 최근 개편안 100건, 발령 사유, 고른 개편안의 검토
/// 결과(없으면 404).
pub async fn directory(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<Directory, ApiProblem> {
    let id = parse_plan_query(query)?;
    let mut tx = begin_read(pool, session).await?;
    let (_, today) = today(&mut tx).await?;
    let rows = sqlx::query_file!("src/reorganization/sql/plans/summaries.sql")
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let mut plans = Vec::with_capacity(rows.len());
    for row in rows {
        plans.push(Summary {
            id: row.id,
            title: row.title,
            effective_on: row.effective_on,
            status: PlanStatus::parse(&row.status)?,
            change_count: row.change_count,
            failure: row.failure,
            row_version: row.row_version,
        });
    }
    let reasons = sqlx::query_file_as!(Reason, "src/reorganization/sql/plans/reasons.sql")
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let selected = match id {
        Some(raw) => {
            let plan = load_plans(
                &mut tx,
                Filter {
                    id: Some(parse_id(&raw)?),
                    ..Filter::default()
                },
            )
            .await?
            .into_iter()
            .next()
            .ok_or_else(missing)?;
            Some(detail(&mut tx, plan, &today).await?)
        }
        None => None,
    };
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(Directory {
        today,
        plans,
        reasons,
        selected,
    })
}

/// TS `previousDay`(reorganization.ts:93-96). DB 날짜라 형식은 언제나 맞다.
fn previous_day(day: &str) -> Result<String, ApiProblem> {
    let mut parts = day.splitn(3, '-').map(str::parse::<i32>);
    let (Some(Ok(year)), Some(Ok(month)), Some(Ok(date))) =
        (parts.next(), parts.next(), parts.next())
    else {
        return Err(ApiProblem::internal());
    };
    let month = u8::try_from(month)
        .ok()
        .and_then(|month| time::Month::try_from(month).ok())
        .ok_or_else(ApiProblem::internal)?;
    let date = u8::try_from(date).map_err(|_| ApiProblem::internal())?;
    time::Date::from_calendar_date(year, month, date)
        .ok()
        .and_then(time::Date::previous_day)
        .map(crate::org_master::iso)
        .ok_or_else(ApiProblem::internal)
}

/// TS `detail`: 작성 중이거나 예약한 개편안은 예약 흐름에서 다시 검증하고, 적용/취소/실패한 개편안은
/// 효력일 전날 조직에 다시 적용해 보여 준다.
async fn detail(tx: &mut Tx, plan: StoredPlan, today: &str) -> Result<Detail, ApiProblem> {
    let pop = population(tx).await?;
    let (before, after, issues) = match plan.status {
        PlanStatus::Draft | PlanStatus::Confirmed => {
            let result = timeline(tx, &pop, Some(&plan), None).await?;
            let mut issues = result.issues;
            issues.extend(result.conflicts);
            if plan.status == PlanStatus::Draft && plan.effective_on.as_str() <= today {
                issues.insert(0, "효력일은 내일 이후로 지정하세요.".to_owned());
            }
            (result.before, result.after, issues)
        }
        _ => {
            let before = state_at(tx, &pop, &previous_day(&plan.effective_on)?, today).await?;
            let after = rules::apply_plan(&before, &plan.changes, &plan.effective_on);
            (before, after, Vec::new())
        }
    };
    let visible = |state: &OrgState| rules::chart_nodes(&on(&pop, state, &plan.effective_on, true));
    Ok(Detail {
        diff: rules::diff_rows(&before, &plan.changes, &pop.labels),
        before: visible(&before),
        after: visible(&after),
        id: plan.id,
        title: plan.title,
        effective_on: plan.effective_on,
        status: plan.status,
        change_count: plan.changes.len(),
        failure: plan.failure,
        row_version: plan.row_version,
        reason_id: plan.reason_id,
        changes: plan.changes,
        issues,
    })
}

// `reorganizationCommand.safeParse(body).data`. 직렬화 키 순서가 Zod shape 순서(action이 먼저)와 같아 그대로
// 해시 입력이 된다(reorganization.ts:429-442 `command(..., input, ...)`). UUID는 원문 문자열이다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum ReorganizationCommand {
    #[serde(rename_all = "camelCase")]
    Save {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: Option<String>,
        #[schema(minimum = 1)]
        row_version: Option<i64>,
        #[schema(min_length = 1, max_length = 120)]
        title: String,
        #[schema(format = Date)]
        effective_on: String,
        #[schema(format = Uuid)]
        reason_id: Option<String>,
        #[schema(max_items = 200)]
        changes: Vec<Change>,
    },
    #[serde(rename_all = "camelCase")]
    Confirm {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

const CREATE_KEYS: &[&str] = &["kind", "orgId", "code", "name", "parentId"];

/// `reorganizationChange`(discriminatedUnion "kind"). 메시지는 쓰지 않으므로 통과 여부만 본다.
fn parse_change(value: &Value) -> Option<Change> {
    let object = value.as_object()?;
    let mut f = Fields::new(object);
    let change = match object.get("kind").and_then(Value::as_str)? {
        "CREATE" => {
            let org_id = f.uuid("orgId");
            let code = code(&mut f, "code");
            let name = f.trimmed("name", 1, 120);
            let parent_id = nullable_uuid(&mut f, "parentId", object.get("parentId"));
            f.strict(CREATE_KEYS);
            f.finish(|| {
                Some(Change::Create {
                    org_id: org_id?,
                    code: code?,
                    name: name?,
                    parent_id: parent_id?,
                })
            })
        }
        "RENAME" => {
            let org_id = f.uuid("orgId");
            let name = f.trimmed("name", 1, 120);
            f.strict(&["kind", "orgId", "name"]);
            f.finish(|| {
                Some(Change::Rename {
                    org_id: org_id?,
                    name: name?,
                })
            })
        }
        "MOVE" => {
            let org_id = f.uuid("orgId");
            let parent_id = nullable_uuid(&mut f, "parentId", object.get("parentId"));
            f.strict(&["kind", "orgId", "parentId"]);
            f.finish(|| {
                Some(Change::Move {
                    org_id: org_id?,
                    parent_id: parent_id?,
                })
            })
        }
        "CLOSE" => {
            let org_id = f.uuid("orgId");
            f.strict(&["kind", "orgId"]);
            f.finish(|| Some(Change::Close { org_id: org_id? }))
        }
        "ASSIGN" => {
            let employee_id = f.uuid("employeeId");
            let org_id = f.uuid("orgId");
            f.strict(&["kind", "employeeId", "orgId"]);
            f.finish(|| {
                Some(Change::Assign {
                    employee_id: employee_id?,
                    org_id: org_id?,
                })
            })
        }
        _ => return None,
    };
    change.ok()
}

/// `z.array(reorganizationChange).max(200)`.
fn parse_changes(value: Option<&Value>) -> Option<Vec<Change>> {
    let items = value?.as_array()?;
    if items.len() > 200 {
        return None;
    }
    items.iter().map(parse_change).collect()
}

impl ReorganizationCommand {
    /// `reorganizationCommand.safeParse`. 실패하면 Zod 세부 없이 422 "조직개편안 입력값을 확인하세요."다
    /// (reorganization.ts:429-430, 권한 확인 전).
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid(INVALID);
        let object = expect_object(body).map_err(|_| invalid())?;
        let mut f = Fields::new(object);
        let parsed = match object.get("action").and_then(Value::as_str) {
            Some("save") => {
                let request_id = f.uuid("requestId");
                let id = nullable_uuid(&mut f, "id", object.get("id"));
                let row_version = nullable_version(&mut f, "rowVersion", object.get("rowVersion"));
                let title = f.trimmed("title", 1, 120);
                let effective_on = f.iso_date("effectiveOn");
                let reason_id = nullable_uuid(&mut f, "reasonId", object.get("reasonId"));
                let changes = parse_changes(object.get("changes"));
                if changes.is_none() {
                    f.fail("changes", "Invalid input");
                }
                f.strict(&[
                    "action",
                    "requestId",
                    "id",
                    "rowVersion",
                    "title",
                    "effectiveOn",
                    "reasonId",
                    "changes",
                ]);
                f.finish(|| {
                    Some(Self::Save {
                        request_id: request_id?,
                        id: id?,
                        row_version: row_version?,
                        title: title?,
                        effective_on: effective_on?,
                        reason_id: reason_id?,
                        changes: changes?,
                    })
                })
            }
            Some(action @ ("confirm" | "cancel")) => {
                let request_id = f.uuid("requestId");
                let id = f.uuid("id");
                let row_version = f.int("rowVersion", 1.0, None);
                f.strict(&["action", "requestId", "id", "rowVersion"]);
                f.finish(|| {
                    let (request_id, id, row_version) = (request_id?, id?, row_version?);
                    Some(if action == "confirm" {
                        Self::Confirm {
                            request_id,
                            id,
                            row_version,
                        }
                    } else {
                        Self::Cancel {
                            request_id,
                            id,
                            row_version,
                        }
                    })
                })
            }
            _ => return Err(invalid()),
        };
        parsed.map_err(|_| invalid())
    }

    pub fn hash_input(&self) -> Value {
        // 문자열, 정수, null만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }

    /// operation과 실패 감사 action(reorganization.ts:432).
    pub fn operation(&self) -> &'static str {
        match self {
            Self::Save { .. } => "org.reorganization.save",
            Self::Confirm { .. } => "org.reorganization.confirm",
            Self::Cancel { .. } => "org.reorganization.cancel",
        }
    }

    fn request_id(&self) -> &str {
        match self {
            Self::Save { request_id, .. }
            | Self::Confirm { request_id, .. }
            | Self::Cancel { request_id, .. } => request_id,
        }
    }

    fn target(&self) -> (Option<&str>, Option<i64>) {
        match self {
            Self::Save {
                id, row_version, ..
            } => (id.as_deref(), *row_version),
            Self::Confirm {
                id, row_version, ..
            }
            | Self::Cancel {
                id, row_version, ..
            } => (Some(id), Some(*row_version)),
        }
    }

    /// 성공 감사 changedFields(reorganization.ts:552-554).
    fn changed_fields(&self) -> &'static [&'static str] {
        match self {
            Self::Save { .. } => &["title", "effectiveOn", "reasonId", "changes"],
            _ => &["status"],
        }
    }
}

/// TS `changeReorganization`: `approvalWrite`(actor 잠금, 재조회, 실패 감사) 안에서 전사 조직 기준 권한, 멱등
/// `command()` 순서로 본다. 본문 검사는 호출 측이 쓰기 전에 끝냈다.
pub async fn change(
    pool: &PgPool,
    session: &Actor,
    input: ReorganizationCommand,
) -> Result<Value, ApiProblem> {
    let operation = input.operation();
    let payload = input.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        operation,
        &[],
        |tx, current| async move {
            if let Err(problem) = require_org_master(session, &current) {
                return (tx, Err(problem));
            }
            let (current, input) = (&current, &input);
            command::run(
                tx,
                current,
                operation,
                input.request_id(),
                &payload,
                input.changed_fields(),
                |mut tx| async move {
                    let result = execute(&mut tx, session, current, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "CONFLICT")
}

fn has_assign(changes: &[Change]) -> bool {
    changes
        .iter()
        .any(|change| matches!(change, Change::Assign { .. }))
}

/// reorganization.ts:443-550.
async fn execute(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    input: &ReorganizationCommand,
) -> Result<Value, ApiProblem> {
    lock_hierarchy(tx).await?;
    let (now, today) = today(tx).await?;
    let (target, expected) = input.target();
    let locked = match target {
        Some(raw) => sqlx::query_file!(
            "src/reorganization/sql/change/plan_lock.sql",
            parse_id(raw)?
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?,
        None => None,
    };
    if target.is_some() && locked.is_none() {
        return Err(missing());
    }
    if let Some(row) = &locked
        && Some(i64::from(row.row_version)) != expected
    {
        return Err(ApiProblem::conflict(
            "조직개편안이 변경되었습니다. 다시 조회하세요.",
            "VERSION_CONFLICT",
        ));
    }
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let row_version = locked
        .as_ref()
        .map_or(0, |row| row.row_version)
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    let reply = |id: Uuid| json!({ "id": id, "rowVersion": row_version });
    if let ReorganizationCommand::Save {
        title,
        effective_on,
        reason_id,
        changes,
        ..
    } = input
    {
        if has_assign(changes) {
            write::require_grant(session, current, Permission::HrRegisterManage)?;
        }
        if locked
            .as_ref()
            .is_some_and(|row| row.status != PlanStatus::Draft.as_str())
        {
            return Err(conflict("예약하거나 취소한 개편안은 수정할 수 없습니다."));
        }
        let reason = reason_id.as_deref().map(parse_id).transpose()?;
        if let Some(reason) = reason {
            sqlx::query_file_scalar!("src/reorganization/sql/change/reason.sql", reason)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?
                .ok_or_else(|| ApiProblem::invalid("발령 사유를 다시 선택하세요."))?;
        }
        let id = match &locked {
            Some(row) => {
                sqlx::query_file!(
                    "src/reorganization/sql/change/update.sql",
                    row.id,
                    title,
                    effective_on,
                    reason,
                    row_version
                )
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
                sqlx::query_file!("src/reorganization/sql/change/clear.sql", row.id)
                    .execute(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
                row.id
            }
            None => sqlx::query_file_scalar!(
                "src/reorganization/sql/change/insert.sql",
                title,
                effective_on,
                reason,
                current.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?,
        };
        if !changes.is_empty() {
            let lines = serde_json::to_value(changes).map_err(|_| ApiProblem::internal())?;
            sqlx::query_file!("src/reorganization/sql/change/changes.sql", id, lines)
                .execute(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?;
        }
        return Ok(reply(id));
    }
    let id = locked.map(|row| row.id).ok_or_else(ApiProblem::internal)?;
    let plan = load_plans(
        tx,
        Filter {
            id: Some(id),
            ..Filter::default()
        },
    )
    .await?
    .into_iter()
    .next()
    .ok_or_else(ApiProblem::internal)?;
    if matches!(input, ReorganizationCommand::Confirm { .. }) {
        if plan.status != PlanStatus::Draft {
            return Err(conflict("작성 중인 개편안만 예약할 수 있습니다."));
        }
        if plan.changes.is_empty() {
            return Err(ApiProblem::invalid("변경 내용을 추가하세요."));
        }
        if plan.effective_on <= today {
            return Err(ApiProblem::invalid("효력일은 내일 이후로 지정하세요."));
        }
        if has_assign(&plan.changes) {
            write::require_grant(session, current, Permission::HrRegisterManage)?;
            if plan.reason_id.is_none() {
                return Err(ApiProblem::invalid("사원 이동에는 발령 사유를 선택하세요."));
            }
        }
        let pop = population(tx).await?;
        let checked = timeline(tx, &pop, Some(&plan), None).await?;
        if let Some(issue) = checked.issues.first() {
            return Err(ApiProblem::invalid(issue));
        }
        if let Some(found) = checked.conflicts.first() {
            return Err(conflict(found));
        }
        sqlx::query_file!(
            "src/reorganization/sql/change/confirm.sql",
            id,
            now,
            current.actor_id,
            row_version
        )
        .execute(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
        return Ok(reply(id));
    }
    if plan.status == PlanStatus::Confirmed {
        if plan.effective_on <= today {
            return Err(conflict("효력일이 된 개편안은 취소할 수 없습니다."));
        }
        if has_assign(&plan.changes) {
            write::require_grant(session, current, Permission::HrRegisterManage)?;
        }
        let pop = population(tx).await?;
        let checked = timeline(tx, &pop, None, Some(&plan)).await?;
        if let Some(found) = checked.conflicts.first() {
            return Err(conflict(found));
        }
    } else if plan.status != PlanStatus::Draft {
        return Err(conflict(
            "작성 중이거나 예약한 개편안만 취소할 수 있습니다.",
        ));
    }
    sqlx::query_file!(
        "src/reorganization/sql/change/cancel.sql",
        id,
        now,
        current.actor_id,
        row_version
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(reply(id))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{INVALID, ReorganizationCommand, previous_day};

    /// `scripts/command-vectors.mjs org-master`가 TS 호출 지점(reorganization.ts:429-442)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/org-master.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let mut seen = 0;
        for operation in fixture["operations"].as_array().unwrap() {
            let name = operation["operation"].as_str().unwrap();
            if !name.starts_with("org.reorganization.") {
                continue;
            }
            assert_eq!(operation["rejectedVariants"], json!([]), "{name}");
            for case in operation["cases"].as_array().unwrap() {
                let label = case["name"].as_str().unwrap();
                let input = ReorganizationCommand::parse(&case["body"]).unwrap();
                assert_eq!(input.operation(), name, "{label}");
                let hashed = input.hash_input();
                assert_eq!(
                    command::stringify(&hashed),
                    case["serialized"],
                    "{name} {label}"
                );
                assert_eq!(command::digest(&hashed), case["sha256"], "{name} {label}");
                seen += 1;
            }
        }
        assert_eq!(seen, 8);
    }

    #[test]
    fn parse_trims_every_change_kind_in_zod_key_order() {
        let id = "11111111-1111-4111-8111-111111111111";
        let body = json!({
            "changes": [
                { "parentId": null, "name": " 신설 ", "code": " AB_1 ", "orgId": id, "kind": "CREATE" },
                { "name": "\t이름\n", "orgId": id, "kind": "RENAME" },
                { "parentId": id, "orgId": id, "kind": "MOVE" },
                { "orgId": id, "kind": "CLOSE" },
                { "orgId": id, "employeeId": id, "kind": "ASSIGN" }
            ],
            "reasonId": null, "effectiveOn": "2099-01-01", "title": " 제목 ",
            "rowVersion": null, "id": null, "requestId": id, "action": "save"
        });
        let parsed = ReorganizationCommand::parse(&body).unwrap();
        assert_eq!(
            command::stringify(&parsed.hash_input()),
            format!(
                concat!(
                    r#"{{"action":"save","requestId":"{id}","id":null,"rowVersion":null,"title":"제목","#,
                    r#""effectiveOn":"2099-01-01","reasonId":null,"changes":["#,
                    r#"{{"kind":"CREATE","orgId":"{id}","code":"AB_1","name":"신설","parentId":null}},"#,
                    r#"{{"kind":"RENAME","orgId":"{id}","name":"이름"}},"#,
                    r#"{{"kind":"MOVE","orgId":"{id}","parentId":"{id}"}},"#,
                    r#"{{"kind":"CLOSE","orgId":"{id}"}},"#,
                    r#"{{"kind":"ASSIGN","employeeId":"{id}","orgId":"{id}"}}]}}"#
                ),
                id = id
            )
        );
        let target = json!({ "rowVersion": 3, "id": id, "requestId": id, "action": "cancel" });
        assert_eq!(
            command::stringify(&ReorganizationCommand::parse(&target).unwrap().hash_input()),
            format!(r#"{{"action":"cancel","requestId":"{id}","id":"{id}","rowVersion":3}}"#)
        );
    }

    #[test]
    fn parse_rejects_like_zod_without_details() {
        let id = "11111111-1111-4111-8111-111111111111";
        let save = json!({
            "action": "save", "requestId": id, "id": null, "rowVersion": null, "title": "제목",
            "effectiveOn": "2099-01-01", "reasonId": null, "changes": []
        });
        let with = |key: &str, value: Value| {
            let mut body = save.clone();
            body[key] = value;
            body
        };
        let without = |key: &str| {
            let mut body = save.clone();
            body.as_object_mut().unwrap().shift_remove(key);
            body
        };
        let create =
            json!({ "kind": "CREATE", "orgId": id, "code": "A", "name": "부서", "parentId": null });
        let mut extra = create.clone();
        extra["memo"] = json!(1);
        let mut bad_code = create.clone();
        bad_code["code"] = json!("a");
        let mut no_parent = create.clone();
        no_parent.as_object_mut().unwrap().shift_remove("parentId");
        for bad in [
            Value::Null,
            json!([]),
            json!({}),
            json!({ "action": "nope" }),
            without("action"),
            without("id"),
            without("rowVersion"),
            without("reasonId"),
            without("changes"),
            with("title", json!("   ")),
            with("title", json!("가".repeat(121))),
            with("effectiveOn", json!("2099-02-30")),
            with("rowVersion", json!(0)),
            with("rowVersion", json!(1.5)),
            with("id", json!("x")),
            with("memo", json!(1)),
            with("changes", json!(null)),
            with("changes", Value::Array(vec![create.clone(); 201])),
            with("changes", json!([{ "kind": "NOPE", "orgId": id }])),
            with("changes", json!([extra])),
            with("changes", json!([bad_code])),
            with("changes", json!([no_parent])),
            with("changes", json!([{ "kind": "RENAME", "orgId": id }])),
            with("changes", json!([{ "kind": "ASSIGN", "employeeId": id }])),
            json!({ "action": "confirm", "requestId": id, "id": id, "rowVersion": null }),
            json!({ "action": "confirm", "requestId": id, "id": null, "rowVersion": 1 }),
            json!({ "action": "cancel", "requestId": id, "id": id, "rowVersion": 1, "title": "x" }),
        ] {
            let problem = ReorganizationCommand::parse(&bad).unwrap_err();
            assert_eq!(
                (
                    problem.status.as_u16(),
                    problem.message.as_str(),
                    problem.details.is_none()
                ),
                (422, INVALID, true),
                "{bad}"
            );
        }
        assert!(
            ReorganizationCommand::parse(&with("changes", Value::Array(vec![create; 200]))).is_ok()
        );
    }

    #[test]
    fn previous_day_crosses_month_and_year() {
        assert_eq!(previous_day("2099-01-01").unwrap(), "2098-12-31");
        assert_eq!(previous_day("2024-03-01").unwrap(), "2024-02-29");
    }
}

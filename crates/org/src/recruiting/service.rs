//! TS `packages/server/recruiting/service.ts` `getRecruiting`, `changeRecruiting`과
//! `packages/contracts/recruiting.ts`의 `recruitmentCommand`, `recruitmentQuery`.
//!
//! 공통 `command()`가 아닌 인라인 멱등이다(모듈 계획 0.2절 인라인 표). 요청 계정을 `app_users` FOR NO KEY
//! UPDATE로 잠그고 `command_results`를 직접 조회, 저장한다. 저장하는 결과는 성공(200)뿐이고 업무 오류는
//! 트랜잭션을 되돌린 뒤 대상 없는 실패 감사만 남긴다. 입사 처리는 같은 트랜잭션에서 사원 원장 행을 만들고,
//! 그 전에 `recruiting:<이메일>` 문자열 잠금을 잡는다(service.ts:266-268).

use ax_auth::policy::{Field, can};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    lock,
    time::{BUSINESS_UTC_OFFSET, business_date, js_iso_string, server_time},
    validate::{Fields, expect_object, is_email, is_iso_date, js_number, js_trim},
    write::{self, RowLock},
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use time::{Date, Month, OffsetDateTime, PrimitiveDateTime, Time};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    common::{can_write, parse_id, search_params, upper_code},
    org_master::{iso, policy},
};

/// command_results operation(service.ts:25).
pub const OPERATION: &str = "recruiting.change";
const PAGE_SIZE: i64 = 25;
const ACTION: &str = "Invalid discriminator value. Expected 'createPosting' | 'closePosting' | 'createCandidate' | 'scheduleInterview' | 'pass' | 'reject' | 'hire'";
const EMPLOYEE_NO: &str = "/^[A-Z0-9-]{1,20}$/";
const NO_POSTING: &str = "채용공고를 찾을 수 없습니다.";

// `recruitmentCommand.parse(body)`. 필드 순서가 Zod 출력의 키 순서다(지원자 동작은 `applicant` 펼침이 action
// 바로 뒤). 그대로 직렬화한 값이 해시 입력이다. UUID는 원문 문자열이다. OpenAPI 계약에 설명이 들어가지 않도록
// 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "action")]
#[schema(as = RecruitmentCommand)]
pub enum RecruitmentCommand {
    #[serde(rename = "createPosting", rename_all = "camelCase")]
    CreatePosting {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        org_id: String,
        code: String,
        title: String,
        position: String,
    },
    #[serde(rename = "closePosting", rename_all = "camelCase")]
    ClosePosting {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        posting_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename = "createCandidate", rename_all = "camelCase")]
    CreateCandidate {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        posting_id: String,
        name: String,
        email: String,
    },
    #[serde(rename = "scheduleInterview", rename_all = "camelCase")]
    ScheduleInterview {
        #[schema(format = Uuid)]
        candidate_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        request_id: String,
        interview_at: String,
    },
    #[serde(rename = "pass", rename_all = "camelCase")]
    Pass {
        #[schema(format = Uuid)]
        candidate_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        request_id: String,
    },
    #[serde(rename = "reject", rename_all = "camelCase")]
    Reject {
        #[schema(format = Uuid)]
        candidate_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        request_id: String,
    },
    #[serde(rename = "hire", rename_all = "camelCase")]
    Hire {
        #[schema(format = Uuid)]
        candidate_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Date)]
        hire_date: String,
        employee_no: String,
    },
}

// `recruitmentQuery.parse(Object.fromEntries(searchParams))`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecruitmentQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    posting_id: Option<String>,
    page: i64,
}

// RecruitmentOverview(packages/contracts/recruiting.ts). 키 순서는 service.ts:125-135 반환 순서다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = RecruitmentOverview)]
pub struct RecruitmentOverview {
    postings: Vec<RecruitmentPosting>,
    can_hire: bool,
    organizations: Vec<RecruitmentOrganization>,
    #[schema(format = Date)]
    today: String,
    candidates: Vec<RecruitmentCandidate>,
    has_next_page: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = RecruitmentPosting)]
pub struct RecruitmentPosting {
    id: Uuid,
    code: String,
    title: String,
    position: String,
    org_name: String,
    is_open: bool,
    row_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = RecruitmentOrganization)]
pub struct RecruitmentOrganization {
    id: Uuid,
    code: String,
    name: String,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = RecruitmentCandidate)]
pub struct RecruitmentCandidate {
    id: Uuid,
    name: String,
    email: String,
    stage: String,
    employee_id: Option<Uuid>,
    employee_no: Option<String>,
    interview_at: Option<String>,
    #[schema(format = Date)]
    hire_date: Option<String>,
    row_version: i32,
}

/// `z.string().trim().toLowerCase().pipe(z.email().max(254))`. 형식과 길이 실패를 함께 낸다.
fn email(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = js_trim(f.string(key)?).to_lowercase();
    let valid = is_email(&value);
    if !valid {
        f.fail(key, "Invalid email address");
    }
    if value.chars().count() > 254 {
        f.fail(key, "Too big: expected string to have <=254 characters");
        return None;
    }
    valid.then_some(value)
}

/// `YYYY-MM-DDTHH:MM`의 날짜와 시각. 형식이 아니면 `None`.
fn local_minute(text: &str) -> Option<(Date, Time)> {
    let bytes = text.as_bytes();
    if bytes.len() != 16 || !text.is_ascii() || bytes[10] != b'T' || bytes[13] != b':' {
        return None;
    }
    if !is_iso_date(&text[..10]) {
        return None;
    }
    let number = |range: std::ops::Range<usize>| text[range].parse::<u8>().ok();
    let (year, month, day) = (
        text[..4].parse::<i32>().ok()?,
        number(5..7)?,
        number(8..10)?,
    );
    let (hour, minute) = (number(11..13)?, number(14..16)?);
    if !bytes[11..13]
        .iter()
        .chain(&bytes[14..16])
        .all(u8::is_ascii_digit)
    {
        return None;
    }
    let date = Date::from_calendar_date(year, Month::try_from(month).ok()?, day).ok()?;
    Some((date, Time::from_hms(hour, minute, 0).ok()?))
}

/// `z.iso.datetime({ local: true, precision: -1 }).refine((value) => !value.endsWith("Z"))`. 형식은 분 단위
/// 지역 시각이고 끝의 `Z`도 받는다. 형식 실패는 refine을 막지 않아 둘 다 낼 수 있다.
fn interview_at(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = f.string(key)?;
    let zulu = value.ends_with('Z');
    let valid = local_minute(value.strip_suffix('Z').unwrap_or(value)).is_some();
    if !valid {
        f.fail(key, "Invalid ISO datetime");
    }
    if zulu {
        f.fail(key, "Invalid input");
    }
    (valid && !zulu).then(|| value.to_owned())
}

/// `z.string().trim().transform(toUpperCase).pipe(/^[A-Z0-9-]{1,20}$/)`. 대문자는 JS처럼 유니코드 규칙이다
/// (`ß`는 `SS`).
fn employee_no(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = js_trim(f.string(key)?).to_uppercase();
    if (1..=20).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-')
    {
        Some(value)
    } else {
        f.fail(
            key,
            format!("Invalid string: must match pattern {EMPLOYEE_NO}"),
        );
        None
    }
}

/// 지원자 동작 공통 `applicant = { candidateId, rowVersion, requestId }`.
fn applicant(f: &mut Fields<'_>) -> (Option<String>, Option<i64>, Option<String>) {
    let candidate_id = f.uuid("candidateId");
    let row_version = f.positive("rowVersion", None);
    let request_id = f.uuid("requestId");
    (candidate_id, row_version, request_id)
}

const APPLICANT: [&str; 4] = ["action", "candidateId", "rowVersion", "requestId"];

impl RecruitmentCommand {
    /// `recruitmentCommand`(action 판별 union, 각 객체 strict). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        match object.get("action").and_then(Value::as_str) {
            Some("createPosting") => {
                let request_id = f.uuid("requestId");
                let org_id = f.uuid("orgId");
                let code = upper_code(&mut f, object, "code");
                let title = f.trimmed("title", 1, 100);
                let position = f.trimmed("position", 1, 50);
                f.strict(&["action", "requestId", "orgId", "code", "title", "position"]);
                f.finish(|| {
                    Some(Self::CreatePosting {
                        request_id: request_id?,
                        org_id: org_id?,
                        code: code?,
                        title: title?,
                        position: position?,
                    })
                })
            }
            Some("closePosting") => {
                let request_id = f.uuid("requestId");
                let posting_id = f.uuid("postingId");
                let row_version = f.positive("rowVersion", None);
                f.strict(&["action", "requestId", "postingId", "rowVersion"]);
                f.finish(|| {
                    Some(Self::ClosePosting {
                        request_id: request_id?,
                        posting_id: posting_id?,
                        row_version: row_version?,
                    })
                })
            }
            Some("createCandidate") => {
                let request_id = f.uuid("requestId");
                let posting_id = f.uuid("postingId");
                let name = f.trimmed("name", 1, 80);
                let email = email(&mut f, "email");
                f.strict(&["action", "requestId", "postingId", "name", "email"]);
                f.finish(|| {
                    Some(Self::CreateCandidate {
                        request_id: request_id?,
                        posting_id: posting_id?,
                        name: name?,
                        email: email?,
                    })
                })
            }
            Some("scheduleInterview") => {
                let (candidate_id, row_version, request_id) = applicant(&mut f);
                let interview_at = interview_at(&mut f, "interviewAt");
                f.strict(&[&APPLICANT[..], &["interviewAt"]].concat());
                f.finish(|| {
                    Some(Self::ScheduleInterview {
                        candidate_id: candidate_id?,
                        row_version: row_version?,
                        request_id: request_id?,
                        interview_at: interview_at?,
                    })
                })
            }
            Some(action @ ("pass" | "reject")) => {
                let (candidate_id, row_version, request_id) = applicant(&mut f);
                f.strict(&APPLICANT);
                f.finish(|| {
                    let (candidate_id, row_version, request_id) =
                        (candidate_id?, row_version?, request_id?);
                    Some(if action == "pass" {
                        Self::Pass {
                            candidate_id,
                            row_version,
                            request_id,
                        }
                    } else {
                        Self::Reject {
                            candidate_id,
                            row_version,
                            request_id,
                        }
                    })
                })
            }
            Some("hire") => {
                let (candidate_id, row_version, request_id) = applicant(&mut f);
                let hire_date = f.iso_date("hireDate");
                let employee_no = employee_no(&mut f, "employeeNo");
                f.strict(&[&APPLICANT[..], &["hireDate", "employeeNo"]].concat());
                f.finish(|| {
                    Some(Self::Hire {
                        candidate_id: candidate_id?,
                        row_version: row_version?,
                        request_id: request_id?,
                        hire_date: hire_date?,
                        employee_no: employee_no?,
                    })
                })
            }
            _ => {
                f.abort("action", ACTION);
                f.finish(|| None)
            }
        }
    }

    /// 해시 입력 `JSON.stringify(command)`(service.ts:330-332).
    pub fn hash_input(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    fn request_id(&self) -> &str {
        match self {
            Self::CreatePosting { request_id, .. }
            | Self::ClosePosting { request_id, .. }
            | Self::CreateCandidate { request_id, .. }
            | Self::ScheduleInterview { request_id, .. }
            | Self::Pass { request_id, .. }
            | Self::Reject { request_id, .. }
            | Self::Hire { request_id, .. } => request_id,
        }
    }

    /// 감사 action `"recruiting." + command.action`(service.ts:333).
    fn action(&self) -> &'static str {
        match self {
            Self::CreatePosting { .. } => "recruiting.createPosting",
            Self::ClosePosting { .. } => "recruiting.closePosting",
            Self::CreateCandidate { .. } => "recruiting.createCandidate",
            Self::ScheduleInterview { .. } => "recruiting.scheduleInterview",
            Self::Pass { .. } => "recruiting.pass",
            Self::Reject { .. } => "recruiting.reject",
            Self::Hire { .. } => "recruiting.hire",
        }
    }
}

impl RecruitmentQuery {
    /// `recruitmentQuery`(z.object, 정의 밖 키는 버린다). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object = search_params(query);
        let mut f = Fields::new(&object);
        let posting_id = f.optional_uuid("postingId");
        // z.coerce.number().int().min(1).max(10000).default(1)
        let page = match object.get("page").and_then(Value::as_str) {
            Some(text) => f.checked_int("page", js_number(text), 1.0, Some(10_000.0)),
            None => Some(1),
        };
        f.finish(|| {
            Some(Self {
                posting_id: posting_id?,
                page: page?,
            })
        })
    }
}

fn denied() -> ApiProblem {
    ApiProblem::forbidden("채용과 입사를 관리할 권한이 없습니다.")
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "RECRUITMENT_CONFLICT")
}

/// service.ts:29-57 `authorize`. 다시 읽은 계정과 입사 처리 가능 여부(요청 시점과 현재 역할 모두
/// `emp.create`와 연락처 쓰기 권한)를 돌려준다.
async fn authorize(
    tx: &mut Tx,
    session: &Actor,
    lock: RowLock,
) -> Result<(Actor, bool), ApiProblem> {
    if session.data_scope != DataScope::All || !can(session, Permission::RecruitingManage) {
        return Err(denied());
    }
    let actor = write::reload(tx, session, lock, policy)
        .await?
        .filter(|current| {
            current.authz_version == session.authz_version
                && current.data_scope == DataScope::All
                && current.permissions.contains(&Permission::RecruitingManage)
        })
        .ok_or_else(denied)?;
    let can_hire = can(session, Permission::EmpCreate)
        && actor.permissions.contains(&Permission::EmpCreate)
        && can_write(session, Field::Contact)
        && can_write(&actor, Field::Contact);
    Ok((actor, can_hire))
}

struct CandidateRow {
    id: Uuid,
    name: String,
    email: String,
    stage: String,
    employee_id: Option<Uuid>,
    employee_no: Option<String>,
    interview_ms: Option<i64>,
    hire_date: Option<String>,
    row_version: i32,
}

/// TS `getRecruiting`. 조회 조건 422는 route가 먼저 낸다. 읽기 전용 REPEATABLE READ 트랜잭션이다.
pub async fn read(
    pool: &PgPool,
    session: &Actor,
    query: RecruitmentQuery,
) -> Result<RecruitmentOverview, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let (_, can_hire) = authorize(&mut tx, session, RowLock::Unlocked).await?;
    let postings = sqlx::query_file_as!(RecruitmentPosting, "src/recruiting/sql/read/postings.sql")
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    // TS `posting.id === query.postingId`: DB의 소문자 id와 원문 문자열 비교다.
    if let Some(raw) = &query.posting_id
        && !postings
            .iter()
            .any(|posting| posting.id.to_string() == *raw)
    {
        return Err(ApiProblem::not_found(NO_POSTING));
    }
    let organizations = sqlx::query_file_as!(
        RecruitmentOrganization,
        "src/recruiting/sql/read/organizations.sql"
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|error| db_error(&error))?;
    let candidates = match &query.posting_id {
        Some(raw) => sqlx::query_file_as!(
            CandidateRow,
            "src/recruiting/sql/read/candidates.sql",
            parse_id(raw)?,
            PAGE_SIZE + 1,
            (query.page - 1) * PAGE_SIZE
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?,
        None => Vec::new(),
    };
    let today = iso(business_date(server_time(&mut tx).await?));
    tx.commit().await.map_err(|error| db_error(&error))?;
    let has_next_page = i64::try_from(candidates.len()).unwrap_or(i64::MAX) > PAGE_SIZE;
    let candidates = candidates
        .into_iter()
        .take(25)
        .map(|row| {
            let interview_at = match row.interview_ms {
                Some(ms) => Some(js_iso_string(ms).ok_or_else(ApiProblem::internal)?),
                None => None,
            };
            Ok(RecruitmentCandidate {
                id: row.id,
                name: row.name,
                email: row.email,
                stage: row.stage,
                employee_id: row.employee_id,
                employee_no: row.employee_no,
                interview_at,
                hire_date: row.hire_date,
                row_version: row.row_version,
            })
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    Ok(RecruitmentOverview {
        postings,
        can_hire,
        organizations,
        today,
        candidates,
        has_next_page,
    })
}

/// 성공한 변경의 결과와 감사 내용(service.ts:163-167, :188, :204-208, :323).
struct Change {
    id: Uuid,
    subject_ids: Vec<Uuid>,
    fields: Vec<&'static str>,
}

/// TS `changeRecruiting`. 트랜잭션이 오류로 끝나면 별도 연결로 대상 없는 실패 감사(403은 DENIED, 나머지
/// FAILED)를 쓴다(service.ts:379-386).
pub async fn change(
    pool: &PgPool,
    session: &Actor,
    input: RecruitmentCommand,
) -> Result<Value, ApiProblem> {
    match transaction(pool, session, &input).await {
        Ok(body) => Ok(body),
        Err(problem) => {
            let outcome = if problem.status == StatusCode::FORBIDDEN {
                AuditOutcome::Denied
            } else {
                AuditOutcome::Failed
            };
            let event = AuditEvent::new(session, input.action(), outcome);
            audit::write_failure(pool, event).await?;
            Err(problem)
        }
    }
}

async fn transaction(
    pool: &PgPool,
    session: &Actor,
    input: &RecruitmentCommand,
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

/// service.ts:335-378.
async fn locked(
    tx: &mut Tx,
    session: &Actor,
    input: &RecruitmentCommand,
) -> Result<Value, ApiProblem> {
    let (actor, can_hire) = authorize(tx, session, RowLock::NoKeyUpdate).await?;
    if matches!(input, RecruitmentCommand::Hire { .. }) && !can_hire {
        return Err(denied());
    }
    let hash = command::digest(&input.hash_input());
    let actor_id = actor.actor_id;
    if let Some(prior) = command::lookup(tx, actor_id, OPERATION, input.request_id()).await? {
        if prior.authz_version != actor.authz_version {
            return Err(denied());
        }
        if prior.payload_hash != hash {
            return Err(conflict("요청 ID가 다른 내용에 사용되었습니다."));
        }
        return Ok(prior.result);
    }
    let change = apply(tx, input).await?;
    let result = json!({ "id": change.id });
    command::store(
        tx,
        actor_id,
        OPERATION,
        input.request_id(),
        &hash,
        actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(session, input.action(), AuditOutcome::Success);
    event.subject_ids = change.subject_ids.iter().map(Uuid::to_string).collect();
    event.changed_fields = change
        .fields
        .iter()
        .map(|field| (*field).to_owned())
        .collect();
    audit::write(tx, event).await?;
    Ok(result)
}

/// integer 열 한계를 넘으면 TS도 DB 오류(500)다.
fn next_version(version: i32) -> Result<i32, ApiProblem> {
    version.checked_add(1).ok_or_else(ApiProblem::internal)
}

/// 면접 일시 `new Date(interviewAt + "+09:00")`. UTC 연도가 1보다 작으면 TS가 넘기는 ISO 문자열을 DB가
/// 읽지 못해 500이다.
fn interview_instant(local: &str) -> Result<OffsetDateTime, ApiProblem> {
    let (date, time) = local_minute(local).ok_or_else(ApiProblem::internal)?;
    let at = PrimitiveDateTime::new(date, time).assume_offset(BUSINESS_UTC_OFFSET);
    if at.to_offset(time::UtcOffset::UTC).year() < 1 {
        return Err(ApiProblem::internal());
    }
    Ok(at)
}

/// service.ts:141-324 `apply`.
async fn apply(tx: &mut Tx, input: &RecruitmentCommand) -> Result<Change, ApiProblem> {
    let (candidate_id, row_version) = match input {
        RecruitmentCommand::CreatePosting {
            org_id,
            code,
            title,
            position,
            ..
        } => {
            let org = parse_id(org_id)?;
            sqlx::query_file_scalar!("src/recruiting/sql/save/organization.sql", org)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?
                .ok_or_else(|| ApiProblem::invalid("채용 조직을 다시 선택하세요."))?;
            let id = sqlx::query_file_scalar!(
                "src/recruiting/sql/save/insert_posting.sql",
                code,
                title,
                position,
                org
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| conflict("이미 등록된 채용공고 코드입니다."))?;
            return Ok(Change {
                id,
                subject_ids: vec![id],
                fields: vec!["code", "title", "position", "orgId"],
            });
        }
        RecruitmentCommand::ClosePosting { posting_id, .. }
        | RecruitmentCommand::CreateCandidate { posting_id, .. } => {
            let posting = sqlx::query_file!(
                "src/recruiting/sql/save/posting_lock.sql",
                parse_id(posting_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| ApiProblem::not_found(NO_POSTING))?;
            if !posting.is_open {
                return Err(conflict("접수가 종료된 채용공고입니다."));
            }
            return match input {
                RecruitmentCommand::ClosePosting { row_version, .. } => {
                    if i64::from(posting.row_version) != *row_version {
                        return Err(conflict("채용공고가 변경되었습니다. 다시 조회하세요."));
                    }
                    sqlx::query_file!(
                        "src/recruiting/sql/save/close_posting.sql",
                        posting.id,
                        next_version(posting.row_version)?
                    )
                    .execute(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
                    Ok(Change {
                        id: posting.id,
                        subject_ids: vec![posting.id],
                        fields: vec!["isOpen"],
                    })
                }
                RecruitmentCommand::CreateCandidate { name, email, .. } => {
                    let id = sqlx::query_file_scalar!(
                        "src/recruiting/sql/save/insert_candidate.sql",
                        posting.id,
                        name,
                        email
                    )
                    .fetch_optional(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?
                    .ok_or_else(|| conflict("이메일이 같은 지원자가 공고에 등록되어 있습니다."))?;
                    Ok(Change {
                        id,
                        subject_ids: vec![posting.id, id],
                        fields: vec!["stage"],
                    })
                }
                _ => Err(ApiProblem::internal()),
            };
        }
        RecruitmentCommand::ScheduleInterview {
            candidate_id,
            row_version,
            ..
        }
        | RecruitmentCommand::Pass {
            candidate_id,
            row_version,
            ..
        }
        | RecruitmentCommand::Reject {
            candidate_id,
            row_version,
            ..
        }
        | RecruitmentCommand::Hire {
            candidate_id,
            row_version,
            ..
        } => (candidate_id, *row_version),
    };
    let candidate = sqlx::query_file!(
        "src/recruiting/sql/save/candidate_lock.sql",
        parse_id(candidate_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::not_found("지원자를 찾을 수 없습니다."))?;
    if i64::from(candidate.row_version) != row_version {
        return Err(conflict("지원자 상태가 변경되었습니다. 다시 조회하세요."));
    }
    let mut subject_ids = vec![candidate.id, candidate.posting_id];
    let mut fields = vec!["stage"];
    let mut interview = None;
    let mut employee = None;
    let mut hire = None;
    let stage = match input {
        RecruitmentCommand::ScheduleInterview { interview_at, .. } => {
            if candidate.stage != "APPLIED" && candidate.stage != "INTERVIEW" {
                return Err(conflict("현재 단계에서는 면접 일시를 등록할 수 없습니다."));
            }
            interview = Some(interview_instant(interview_at)?);
            fields.push("interviewAt");
            "INTERVIEW"
        }
        RecruitmentCommand::Pass { .. } => {
            let now = server_time(tx).await?;
            if candidate.stage != "INTERVIEW" || candidate.interview_at.is_none_or(|at| at > now) {
                return Err(conflict(
                    "면접 일시가 지난 지원자만 합격 처리할 수 있습니다.",
                ));
            }
            "PASSED"
        }
        RecruitmentCommand::Reject { .. } => {
            if candidate.stage != "INTERVIEW" && candidate.stage != "APPLIED" {
                return Err(conflict(
                    "접수 또는 면접 단계의 지원자만 불합격 처리할 수 있습니다.",
                ));
            }
            "REJECTED"
        }
        RecruitmentCommand::Hire {
            hire_date,
            employee_no,
            ..
        } => {
            let interviewed = match (candidate.stage.as_str(), candidate.interview_at) {
                ("PASSED", Some(at)) => at,
                _ => return Err(conflict("합격 지원자만 사원 원장에 등록할 수 있습니다.")),
            };
            let today = iso(business_date(server_time(tx).await?));
            if *hire_date > today || *hire_date < iso(business_date(interviewed)) {
                return Err(ApiProblem::invalid(
                    "면접일 이후부터 오늘까지의 입사일을 선택하세요.",
                ));
            }
            lock::xact_text(tx, &format!("recruiting:{}", candidate.email)).await?;
            let duplicate =
                sqlx::query_file_scalar!("src/recruiting/sql/save/duplicate.sql", candidate.email)
                    .fetch_one(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
            if duplicate {
                return Err(conflict(
                    "이메일이 같은 사원이 이미 원장에 등록되어 있습니다.",
                ));
            }
            let posting =
                sqlx::query_file!("src/recruiting/sql/save/posting.sql", candidate.posting_id)
                    .fetch_one(&mut **tx)
                    .await
                    .map_err(|error| db_error(&error))?;
            let id = sqlx::query_file_scalar!(
                "src/recruiting/sql/save/insert_employee.sql",
                employee_no,
                candidate.name,
                candidate.email,
                posting.org_id,
                posting.position,
                hire_date
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| conflict("이미 등록된 사번입니다."))?;
            employee = Some(id);
            hire = Some(hire_date.clone());
            fields.extend(["employeeId", "hireDate"]);
            subject_ids.push(id);
            "HIRED"
        }
        _ => return Err(ApiProblem::internal()),
    };
    sqlx::query_file!(
        "src/recruiting/sql/save/update_candidate.sql",
        candidate.id,
        next_version(candidate.row_version)?,
        stage,
        interview,
        employee,
        hire
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(Change {
        id: employee.unwrap_or(candidate.id),
        subject_ids,
        fields,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{RecruitmentCommand, RecruitmentQuery, interview_instant};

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

    /// `scripts/command-vectors.mjs recruiting`이 TS 호출 지점(route.ts:35, service.ts:330)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("../kernel/tests/fixtures/command-vectors/recruiting.json");
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0]["operation"], super::OPERATION);
        assert_eq!(operations[0]["rejectedVariants"], json!([]));
        let cases = operations[0]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 7);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let hashed = RecruitmentCommand::parse(&case["body"])
                .unwrap()
                .hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
    }

    /// `output/task-4.5/zod-vectors.ts`가 Node 24, Zod 4.6 `recruitmentCommand.safeParse`로 잰 출력과 오류.
    #[test]
    fn command_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/recruiting-performance-zod.json");
        let cases = fixture["recruiting"].as_array().unwrap();
        assert!(cases.len() > 100);
        let mut passed = 0;
        for case in cases {
            let input = &case["input"];
            match RecruitmentCommand::parse(input) {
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
        assert!(passed > 20);
    }

    /// 같은 도구가 `recruitmentQuery.safeParse(검색 조건 객체)`로 잰 출력과 오류.
    #[test]
    fn query_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/recruiting-performance-zod.json");
        let cases = fixture["recruitingQuery"].as_array().unwrap();
        assert!(cases.len() > 15);
        for case in cases {
            let input = case["input"].as_object().unwrap();
            let query: String = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(input.iter().map(|(k, v)| (k, v.as_str().unwrap())))
                .finish();
            match RecruitmentQuery::parse(Some(&query)) {
                Ok(parsed) => assert_eq!(
                    command::stringify(&serde_json::to_value(parsed).unwrap()),
                    case["serialized"],
                    "{query}"
                ),
                Err(problem) => assert_eq!(issues(&problem), case["issues"], "{query}"),
            }
        }
    }

    /// `new Date(interviewAt + "+09:00")`(Node 24에서 잰 toISOString). UTC 연도가 1보다 작으면 500이다.
    #[test]
    fn interview_instant_matches_js_date() {
        let at = interview_instant("2024-02-12T10:30").unwrap();
        assert_eq!(at.unix_timestamp(), 1_707_701_400);
        assert!(interview_instant("0001-01-01T09:00").is_ok());
        assert!(interview_instant("0001-01-01T08:59").is_err());
        assert!(interview_instant("0000-06-01T10:00").is_err());
    }
}

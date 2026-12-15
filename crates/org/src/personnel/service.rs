//! TS `packages/server/personnel/service.ts` `getPersonnel`, `changePersonnel`과
//! `packages/contracts/personnel.ts`의 `personnelCommand`, `personnelQuery`.
//!
//! 공통 `command()`가 아닌 인라인 멱등이다(모듈 계획 0.2절 인라인 표). 요청 계정을 `app_users` FOR NO KEY
//! UPDATE로 잠그고 `command_results`를 직접 조회, 저장한다. 저장하는 결과는 성공(200)뿐이고 업무 오류는
//! 트랜잭션을 되돌린 뒤 대상 없는 실패 감사만 남긴다. TS는 advisory 잠금을 쓰지 않는다.

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    rules::like_contains,
    time::js_iso_string,
    validate::{Fields, expect_object, js_number, js_trim},
    write::{self, RowLock},
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use time::OffsetDateTime;
use utoipa::ToSchema;
use uuid::Uuid;

use crate::{
    common::{nested, optional, search_params},
    org_master::policy,
};

/// command_results operation(service.ts:32).
pub const OPERATION: &str = "personnel.change";
const PAGE_SIZE: i64 = 20;
const KINDS: &[&str] = &[
    "CAREER",
    "EDUCATION",
    "CERTIFICATE",
    "REWARD",
    "DISCIPLINE",
    "EMERGENCY_CONTACT",
    "MILITARY",
];
const SOURCES: &[&str] = &["EMPLOYEE_STATEMENT", "HR_RECORD", "ISSUER_CONFIRMATION"];
const ACTION: &str =
    "Invalid discriminator value. Expected 'create' | 'update' | 'approve' | 'discard'";
const KIND: &str = "Invalid discriminator value. Expected 'CAREER' | 'EDUCATION' | 'CERTIFICATE' | 'REWARD' | 'DISCIPLINE' | 'EMERGENCY_CONTACT' | 'MILITARY'";
const ID_NUMBER: &str = "식별번호를 입력할 수 없습니다.";
const PHONE: &str = r"/^\+?[0-9]{8,15}$/";
const MISSING: &str = "인사기록을 찾을 수 없습니다.";
const NO_EMPLOYEE: &str = "사원을 찾을 수 없습니다.";

// `personnelDetails`(kind 판별 union, 각 객체 strict). 필드 순서가 Zod 출력의 키 순서다. 제목은 trim한 값,
// 전화번호는 공백과 하이픈을 지운 값이다. OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을
// 쓰지 않는다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "kind")]
#[schema(as = PersonnelDetails)]
pub enum PersonnelDetails {
    #[serde(rename = "CAREER")]
    Career {
        employer: String,
        position: String,
        #[schema(format = Date)]
        from: String,
        #[schema(format = Date)]
        to: Option<String>,
    },
    #[serde(rename = "EDUCATION")]
    Education {
        school: String,
        #[schema(value_type = String)]
        level: &'static str,
        major: Option<String>,
        year: i64,
    },
    #[serde(rename = "CERTIFICATE")]
    Certificate {
        title: String,
        issuer: String,
        #[schema(format = Date)]
        date: String,
    },
    #[serde(rename = "REWARD")]
    Reward {
        title: String,
        issuer: String,
        #[schema(format = Date)]
        date: String,
    },
    #[serde(rename = "DISCIPLINE")]
    Discipline {
        #[schema(value_type = String)]
        measure: &'static str,
        #[schema(format = Date)]
        date: String,
    },
    #[serde(rename = "EMERGENCY_CONTACT")]
    EmergencyContact {
        #[schema(value_type = String)]
        relationship: &'static str,
        phone: String,
    },
    #[serde(rename = "MILITARY")]
    Military {
        #[schema(value_type = String)]
        status: &'static str,
    },
}

// `personnelCommand.parse(body)`. 그대로 직렬화한 값이 해시 입력이다. UUID는 원문 문자열이다.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(tag = "action")]
#[schema(as = PersonnelCommand)]
pub enum PersonnelCommand {
    #[serde(rename = "create", rename_all = "camelCase")]
    Create {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        employee_id: String,
        details: PersonnelDetails,
        #[schema(value_type = String)]
        source: &'static str,
    },
    #[serde(rename = "update", rename_all = "camelCase")]
    Update {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        record_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
        details: PersonnelDetails,
        #[schema(value_type = String)]
        source: &'static str,
    },
    #[serde(rename = "approve", rename_all = "camelCase")]
    Approve {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        record_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
    #[serde(rename = "discard", rename_all = "camelCase")]
    Discard {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        record_id: String,
        #[schema(minimum = 1)]
        row_version: i64,
    },
}

// `personnelQuery.parse(Object.fromEntries(searchParams))`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PersonnelQuery {
    view: &'static str,
    employee: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    employee_id: Option<String>,
    kind: &'static str,
    page: i64,
}

// PersonnelOverview(packages/contracts/personnel.ts).
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PersonnelOverview)]
pub struct PersonnelOverview {
    #[schema(value_type = String)]
    view: &'static str,
    can_manage: bool,
    can_self: bool,
    #[schema(value_type = Vec<String>)]
    allowed_kinds: Vec<&'static str>,
    #[schema(value_type = String)]
    kind: &'static str,
    employees: Vec<PersonnelEmployee>,
    selected: Option<PersonnelEmployee>,
    records: Vec<PersonnelRecord>,
    has_next_page: bool,
    can_change: bool,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PersonnelEmployee)]
pub struct PersonnelEmployee {
    id: Uuid,
    employee_no: String,
    name: String,
    org_name: String,
}

// details는 저장한 jsonb 그대로다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = PersonnelRecord)]
pub struct PersonnelRecord {
    id: Uuid,
    kind: String,
    #[schema(value_type = PersonnelDetails)]
    details: Value,
    source: String,
    status: String,
    row_version: i32,
    approved_at: Option<String>,
}

/// JS `/(?<!\d)\d{6}[- ]?\d{7}(?!\d)/.test(value)`. `\d`는 ASCII 숫자다. 앞뒤가 숫자가 아닌 13자리 숫자열,
/// 또는 6자리 숫자열, 하이픈이나 공백 하나, 7자리 숫자열이 있으면 참이다.
fn has_id_number(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    let mut runs = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        if chars[index].is_ascii_digit() {
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            runs.push((start, index));
        } else {
            index += 1;
        }
    }
    runs.iter().any(|(start, end)| end - start == 13)
        || runs.windows(2).any(|pair| {
            let ((a, b), (c, d)) = (pair[0], pair[1]);
            b - a == 6 && c == b + 1 && matches!(chars[b], '-' | ' ') && d - c == 7
        })
}

/// `title`: `z.string().trim().min(1).max(100).refine(식별번호 아님)`. 길이와 refine 실패를 함께 낸다.
fn title(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = js_trim(f.string(key)?);
    let length = value.chars().count();
    let mut ok = true;
    if length < 1 {
        f.fail(key, "Too small: expected string to have >=1 characters");
        ok = false;
    }
    if length > 100 {
        f.fail(key, "Too big: expected string to have <=100 characters");
        ok = false;
    }
    if has_id_number(value) {
        f.fail(key, ID_NUMBER);
        ok = false;
    }
    ok.then(|| value.to_owned())
}

/// `.nullable()`: null은 그대로, 나머지는 `read`.
fn nullable<T>(present: Option<&Value>, read: impl FnOnce() -> Option<T>) -> Option<Option<T>> {
    match present {
        Some(Value::Null) => Some(None),
        _ => read().map(Some),
    }
}

/// `/^\+?[0-9]{8,15}$/`.
fn is_phone(text: &str) -> bool {
    let digits = text.strip_prefix('+').unwrap_or(text);
    (8..=15).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
}

/// 비상 연락처 `phone`: trim, 공백과 하이픈 제거, 정규식, 13자리 숫자 거절.
fn phone(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value: String = js_trim(f.string(key)?)
        .chars()
        .filter(|c| !matches!(c, ' ' | '-'))
        .collect();
    if !is_phone(&value) {
        f.fail(key, format!("Invalid string: must match pattern {PHONE}"));
        None
    } else if value.len() == 13 && value.bytes().all(|b| b.is_ascii_digit()) {
        f.fail(key, ID_NUMBER);
        None
    } else {
        Some(value)
    }
}

/// `personnelDetails` 한 객체. 판별값이 없거나 다르면 `kind` 경로의 union 오류다.
fn details(h: &mut Fields<'_>, object: &Map<String, Value>) -> Option<PersonnelDetails> {
    match object.get("kind").and_then(Value::as_str) {
        Some("CAREER") => {
            let employer = title(h, "employer");
            let position = title(h, "position");
            let from = h.iso_date("from");
            let to = nullable(object.get("to"), || h.iso_date("to"));
            h.strict(&["kind", "employer", "position", "from", "to"]);
            // refine `to === null || from <= to`: 중단 오류가 없을 때만, JS 문자열(UTF-16) 순서로 비교한다.
            if !h.aborted()
                && let (Some(Value::String(start)), Some(Value::String(end))) =
                    (object.get("from"), object.get("to"))
                && start.encode_utf16().cmp(end.encode_utf16()).is_gt()
            {
                h.fail_path(Vec::new(), "종료일은 시작일 이후여야 합니다.");
            }
            Some(PersonnelDetails::Career {
                employer: employer?,
                position: position?,
                from: from?,
                to: to?,
            })
        }
        Some("EDUCATION") => {
            let school = title(h, "school");
            let level = h.one_of(
                "level",
                &[
                    "SECONDARY",
                    "ASSOCIATE",
                    "BACHELOR",
                    "MASTER",
                    "DOCTORATE",
                    "OTHER",
                ],
            );
            let major = nullable(object.get("major"), || title(h, "major"));
            let year = h.int("year", 1900.0, Some(2100.0));
            h.strict(&["kind", "school", "level", "major", "year"]);
            Some(PersonnelDetails::Education {
                school: school?,
                level: level?,
                major: major?,
                year: year?,
            })
        }
        Some(kind @ ("CERTIFICATE" | "REWARD")) => {
            let title_value = title(h, "title");
            let issuer = title(h, "issuer");
            let date = h.iso_date("date");
            h.strict(&["kind", "title", "issuer", "date"]);
            let (title, issuer, date) = (title_value?, issuer?, date?);
            Some(if kind == "CERTIFICATE" {
                PersonnelDetails::Certificate {
                    title,
                    issuer,
                    date,
                }
            } else {
                PersonnelDetails::Reward {
                    title,
                    issuer,
                    date,
                }
            })
        }
        Some("DISCIPLINE") => {
            let measure = h.one_of("measure", &["WARNING", "REPRIMAND", "SUSPENSION", "OTHER"]);
            let date = h.iso_date("date");
            h.strict(&["kind", "measure", "date"]);
            Some(PersonnelDetails::Discipline {
                measure: measure?,
                date: date?,
            })
        }
        Some("EMERGENCY_CONTACT") => {
            let relationship = h.one_of("relationship", &["FAMILY", "FRIEND", "OTHER"]);
            let phone = phone(h, "phone");
            h.strict(&["kind", "relationship", "phone"]);
            Some(PersonnelDetails::EmergencyContact {
                relationship: relationship?,
                phone: phone?,
            })
        }
        Some("MILITARY") => {
            let status = h.one_of("status", &["COMPLETED", "IN_SERVICE", "NOT_APPLICABLE"]);
            h.strict(&["kind", "status"]);
            Some(PersonnelDetails::Military { status: status? })
        }
        _ => {
            h.abort("kind", KIND);
            None
        }
    }
}

impl PersonnelDetails {
    fn kind(&self) -> &'static str {
        match self {
            Self::Career { .. } => "CAREER",
            Self::Education { .. } => "EDUCATION",
            Self::Certificate { .. } => "CERTIFICATE",
            Self::Reward { .. } => "REWARD",
            Self::Discipline { .. } => "DISCIPLINE",
            Self::EmergencyContact { .. } => "EMERGENCY_CONTACT",
            Self::Military { .. } => "MILITARY",
        }
    }
}

impl PersonnelCommand {
    /// `personnelCommand`(action 판별 union, 각 객체 strict). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        match object.get("action").and_then(Value::as_str) {
            Some("create") => {
                let request_id = f.uuid("requestId");
                let employee_id = f.uuid("employeeId");
                let details = nested(&mut f, object, "details", details);
                let source = f.one_of("source", SOURCES);
                f.strict(&["action", "requestId", "employeeId", "details", "source"]);
                f.finish(|| {
                    Some(Self::Create {
                        request_id: request_id?,
                        employee_id: employee_id?,
                        details: details?,
                        source: source?,
                    })
                })
            }
            Some("update") => {
                let request_id = f.uuid("requestId");
                let record_id = f.uuid("recordId");
                let row_version = f.positive("rowVersion", None);
                let details = nested(&mut f, object, "details", details);
                let source = f.one_of("source", SOURCES);
                f.strict(&[
                    "action",
                    "requestId",
                    "recordId",
                    "rowVersion",
                    "details",
                    "source",
                ]);
                f.finish(|| {
                    Some(Self::Update {
                        request_id: request_id?,
                        record_id: record_id?,
                        row_version: row_version?,
                        details: details?,
                        source: source?,
                    })
                })
            }
            Some(action @ ("approve" | "discard")) => {
                let request_id = f.uuid("requestId");
                let record_id = f.uuid("recordId");
                let row_version = f.positive("rowVersion", None);
                f.strict(&["action", "requestId", "recordId", "rowVersion"]);
                f.finish(|| {
                    let (request_id, record_id, row_version) =
                        (request_id?, record_id?, row_version?);
                    Some(if action == "approve" {
                        Self::Approve {
                            request_id,
                            record_id,
                            row_version,
                        }
                    } else {
                        Self::Discard {
                            request_id,
                            record_id,
                            row_version,
                        }
                    })
                })
            }
            _ => {
                f.abort("action", ACTION);
                f.finish(|| None)
            }
        }
    }

    /// 해시 입력 `JSON.stringify(cmd)`(service.ts:326).
    pub fn hash_input(&self) -> Value {
        serde_json::to_value(self).unwrap_or(Value::Null)
    }

    fn request_id(&self) -> &str {
        match self {
            Self::Create { request_id, .. }
            | Self::Update { request_id, .. }
            | Self::Approve { request_id, .. }
            | Self::Discard { request_id, .. } => request_id,
        }
    }

    /// 감사 action `"personnel." + cmd.action`(service.ts:325).
    fn action(&self) -> &'static str {
        match self {
            Self::Create { .. } => "personnel.create",
            Self::Update { .. } => "personnel.update",
            Self::Approve { .. } => "personnel.approve",
            Self::Discard { .. } => "personnel.discard",
        }
    }
}

impl PersonnelQuery {
    /// `personnelQuery`(z.object, 정의 밖 키는 버린다). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(query: Option<&str>) -> Result<Self, ApiProblem> {
        let object = search_params(query);
        let mut f = Fields::new(&object);
        let view = optional(object.contains_key("view"), || {
            f.one_of("view", &["self", "manage"])
        });
        let employee = optional(object.contains_key("employee"), || {
            f.trimmed("employee", 0, 80)
        });
        let employee_id = f.optional_uuid("employeeId");
        let kind = optional(object.contains_key("kind"), || f.one_of("kind", KINDS));
        // z.coerce.number().int().min(1).max(10000).default(1)
        let page = match object.get("page").and_then(Value::as_str) {
            Some(text) => f.checked_int("page", js_number(text), 1.0, Some(10_000.0)),
            None => Some(1),
        };
        f.finish(|| {
            Some(Self {
                view: view?.unwrap_or("self"),
                employee: employee?.unwrap_or_default(),
                employee_id: employee_id?,
                kind: kind?.unwrap_or("CAREER"),
                page: page?,
            })
        })
    }
}

fn denied() -> ApiProblem {
    ApiProblem::forbidden("인사기록카드 열람 또는 처리 권한을 확인하세요.")
}

fn missing() -> ApiProblem {
    ApiProblem::not_found(MISSING)
}

fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

/// 민감 분류의 열람 권한(service.ts:34-38).
fn sensitive(kind: &str) -> Option<Permission> {
    match kind {
        "DISCIPLINE" => Some(Permission::PersonnelDiscipline),
        "EMERGENCY_CONTACT" => Some(Permission::PersonnelContact),
        "MILITARY" => Some(Permission::PersonnelMilitary),
        _ => None,
    }
}

/// service.ts:44-71 `authorize`의 결과. `actor`는 다시 읽은 계정이다.
struct Access {
    actor: Actor,
    manage: bool,
    own: bool,
    manage_kinds: Vec<&'static str>,
}

async fn authorize(tx: &mut Tx, session: &Actor, lock: RowLock) -> Result<Access, ApiProblem> {
    let actor = write::reload(tx, session, lock, policy)
        .await?
        .filter(|current| {
            current.authz_version == session.authz_version
                && current.data_scope == session.data_scope
        })
        .ok_or_else(denied)?;
    let granted = |permission| write::has(session, &actor, permission);
    let manage = actor.data_scope == DataScope::All && granted(Permission::PersonnelManage);
    let own =
        actor.employee_id.is_some() && actor.org_id.is_some() && granted(Permission::PersonnelSelf);
    if !manage && !own {
        return Err(denied());
    }
    let manage_kinds = if manage {
        KINDS
            .iter()
            .copied()
            .filter(|kind| sensitive(kind).is_none_or(granted))
            .collect()
    } else {
        Vec::new()
    };
    Ok(Access {
        actor,
        manage,
        own,
        manage_kinds,
    })
}

struct EmployeeRow {
    id: Uuid,
    employee_no: String,
    name: String,
    org_name: String,
    status: String,
}

impl EmployeeRow {
    fn summary(&self) -> PersonnelEmployee {
        PersonnelEmployee {
            id: self.id,
            employee_no: self.employee_no.clone(),
            name: self.name.clone(),
            org_name: self.org_name.clone(),
        }
    }
}

struct RecordRow {
    id: Uuid,
    kind: String,
    details: Value,
    source: String,
    status: String,
    row_version: i32,
    approved_ms: Option<i64>,
}

/// TS `getPersonnel`. 조회 조건 422는 route가 먼저 낸다. 민감 열람 감사를 쓰므로 읽기 전용이 아닌
/// REPEATABLE READ 트랜잭션이다.
pub async fn read(
    pool: &PgPool,
    session: &Actor,
    query: PersonnelQuery,
) -> Result<PersonnelOverview, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let access = authorize(&mut tx, session, RowLock::Unlocked).await?;
    let own = match (access.own, access.actor.employee_id, access.actor.org_id) {
        (true, Some(employee), Some(org)) => {
            sqlx::query_file_as!(EmployeeRow, "src/personnel/sql/read/own.sql", employee, org)
                .fetch_optional(&mut *tx)
                .await
                .map_err(|error| db_error(&error))?
        }
        _ => None,
    };
    let view = if own.is_none() && access.manage {
        "manage"
    } else {
        query.view
    };
    let manage_view = view == "manage";
    if (manage_view && !access.manage) || (!manage_view && own.is_none()) {
        return Err(denied());
    }
    // TS `query.employeeId !== own.id`: DB의 소문자 id와 원문 문자열 비교다.
    if !manage_view
        && let (Some(raw), Some(own)) = (&query.employee_id, &own)
        && *raw != own.id.to_string()
    {
        return Err(denied());
    }
    let allowed_kinds: Vec<&'static str> = if manage_view {
        access.manage_kinds.clone()
    } else {
        KINDS
            .iter()
            .copied()
            .filter(|kind| *kind != "DISCIPLINE")
            .collect()
    };
    if !allowed_kinds.contains(&query.kind) {
        return Err(denied());
    }
    let list = if manage_view && !query.employee.is_empty() {
        sqlx::query_file_as!(
            EmployeeRow,
            "src/personnel/sql/read/search.sql",
            like_contains(&query.employee)
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
    } else {
        Vec::new()
    };
    let target = match (&query.employee_id, manage_view) {
        (Some(raw), true) => Some(
            sqlx::query_file_as!(
                EmployeeRow,
                "src/personnel/sql/read/target.sql",
                parse_id(raw)?
            )
            .fetch_optional(&mut *tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(|| ApiProblem::not_found(NO_EMPLOYEE))?,
        ),
        _ => None,
    };
    let can_self = own.is_some();
    let selected = if manage_view { target } else { own };
    let records = match &selected {
        Some(employee) => sqlx::query_file_as!(
            RecordRow,
            "src/personnel/sql/read/records.sql",
            employee.id,
            query.kind,
            !manage_view,
            PAGE_SIZE + 1,
            (query.page - 1) * PAGE_SIZE
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?,
        None => Vec::new(),
    };
    if let Some(employee) = &selected
        && sensitive(query.kind).is_some()
    {
        let action = format!(
            "personnel.sensitive_read.{}",
            query.kind.to_ascii_lowercase()
        );
        let mut event = AuditEvent::new(session, &action, AuditOutcome::Success);
        event.subject_ids = vec![employee.id.to_string()];
        audit::write(&mut tx, event).await?;
    }
    tx.commit().await.map_err(|error| db_error(&error))?;
    let has_next_page = records.len() > 20;
    let records = records
        .into_iter()
        .take(20)
        .map(|row| {
            let approved_at = match row.approved_ms {
                Some(ms) => Some(js_iso_string(ms).ok_or_else(ApiProblem::internal)?),
                None => None,
            };
            Ok(PersonnelRecord {
                id: row.id,
                kind: row.kind,
                details: row.details,
                source: row.source,
                status: row.status,
                row_version: row.row_version,
                approved_at,
            })
        })
        .collect::<Result<Vec<_>, ApiProblem>>()?;
    let can_change = manage_view
        && selected.as_ref().is_some_and(|employee| {
            employee.status != "RETIRED" && access.actor.employee_id != Some(employee.id)
        });
    Ok(PersonnelOverview {
        view,
        can_manage: access.manage,
        can_self,
        allowed_kinds,
        kind: query.kind,
        employees: list.iter().map(EmployeeRow::summary).collect(),
        selected: selected.as_ref().map(EmployeeRow::summary),
        records,
        has_next_page,
        can_change,
    })
}

/// 성공한 변경의 결과와 감사 내용. `employee_id`는 등록이면 본문 원문, 나머지는 기록의 사원 id다.
struct Change {
    id: Uuid,
    employee_id: String,
    fields: &'static [&'static str],
}

/// TS `changePersonnel`. 트랜잭션이 오류로 끝나면 별도 연결로 대상 없는 실패 감사(403은 DENIED, 나머지
/// FAILED)를 쓴다(service.ts:390-398).
pub async fn change(
    pool: &PgPool,
    session: &Actor,
    input: PersonnelCommand,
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
    input: &PersonnelCommand,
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

struct TargetRow {
    employee_id: Uuid,
    kind: String,
}

/// 처리할 수 있는 분류의 기록(service.ts:226-241, :337-345).
async fn target(tx: &mut Tx, access: &Access, raw: &str) -> Result<TargetRow, ApiProblem> {
    let kinds: Vec<String> = access
        .manage_kinds
        .iter()
        .map(|kind| (*kind).to_owned())
        .collect();
    sqlx::query_file_as!(
        TargetRow,
        "src/personnel/sql/save/target.sql",
        parse_id(raw)?,
        &kinds
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(missing)
}

/// service.ts:328-389.
async fn locked(
    tx: &mut Tx,
    session: &Actor,
    input: &PersonnelCommand,
) -> Result<Value, ApiProblem> {
    let access = authorize(tx, session, RowLock::NoKeyUpdate).await?;
    if !access.manage {
        return Err(denied());
    }
    match input {
        PersonnelCommand::Create { details, .. } | PersonnelCommand::Update { details, .. } => {
            if !access.manage_kinds.contains(&details.kind()) {
                return Err(denied());
            }
        }
        PersonnelCommand::Approve { record_id, .. }
        | PersonnelCommand::Discard { record_id, .. } => {
            target(tx, &access, record_id).await?;
        }
    }
    let hash = command::digest(&input.hash_input());
    let actor_id = access.actor.actor_id;
    if let Some(prior) = command::lookup(tx, actor_id, OPERATION, input.request_id()).await? {
        if prior.authz_version != access.actor.authz_version {
            return Err(denied());
        }
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "요청 ID가 다른 내용에 사용되었습니다.",
                "PERSONNEL_CONFLICT",
            ));
        }
        return Ok(prior.result);
    }
    let change = apply(tx, &access, input).await?;
    let result = json!({ "id": change.id });
    command::store(
        tx,
        actor_id,
        OPERATION,
        input.request_id(),
        &hash,
        access.actor.authz_version,
        200,
        &result,
    )
    .await?;
    let mut event = AuditEvent::new(session, input.action(), AuditOutcome::Success);
    event.subject_ids = vec![change.employee_id, change.id.to_string()];
    event.changed_fields = change
        .fields
        .iter()
        .map(|field| (*field).to_owned())
        .collect();
    audit::write(tx, event).await?;
    Ok(result)
}

fn conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "PERSONNEL_CONFLICT")
}

/// service.ts:220-319 `apply`.
async fn apply(
    tx: &mut Tx,
    access: &Access,
    input: &PersonnelCommand,
) -> Result<Change, ApiProblem> {
    let (kind, employee_id) = match input {
        PersonnelCommand::Create {
            employee_id,
            details,
            ..
        } => (details.kind().to_owned(), employee_id.clone()),
        PersonnelCommand::Update { record_id, .. }
        | PersonnelCommand::Approve { record_id, .. }
        | PersonnelCommand::Discard { record_id, .. } => {
            let row = target(tx, access, record_id).await?;
            (row.kind, row.employee_id.to_string())
        }
    };
    if !access.manage_kinds.contains(&kind.as_str()) {
        return Err(denied());
    }
    let employee = sqlx::query_file!(
        "src/personnel/sql/save/employee_lock.sql",
        parse_id(&employee_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(|| ApiProblem::not_found(NO_EMPLOYEE))?;
    if access.actor.employee_id == Some(employee.id) {
        return Err(ApiProblem::forbidden(
            "관리자가 본인의 인사기록을 처리할 수 없습니다.",
        ));
    }
    if employee.status == "RETIRED" {
        return Err(conflict("퇴직 사원의 인사기록은 읽기 전용입니다."));
    }
    let actor_id = access.actor.actor_id;
    let (record_id, row_version) = match input {
        PersonnelCommand::Create {
            details, source, ..
        } => {
            let id = sqlx::query_file_scalar!(
                "src/personnel/sql/save/insert.sql",
                employee.id,
                kind,
                json!(details),
                source,
                actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            return Ok(Change {
                id,
                employee_id,
                fields: &["kind", "source", "status"],
            });
        }
        PersonnelCommand::Update {
            record_id,
            row_version,
            ..
        }
        | PersonnelCommand::Approve {
            record_id,
            row_version,
            ..
        }
        | PersonnelCommand::Discard {
            record_id,
            row_version,
            ..
        } => (record_id, *row_version),
    };
    let row = sqlx::query_file!(
        "src/personnel/sql/save/record_lock.sql",
        parse_id(record_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(missing)?;
    if i64::from(row.row_version) != row_version {
        return Err(conflict("인사기록이 변경되었습니다. 다시 조회하세요."));
    }
    if row.status != "DRAFT" {
        return Err(conflict("작성 중인 인사기록만 변경할 수 있습니다."));
    }
    let now = OffsetDateTime::now_utc();
    let mut patch = Patch {
        details: None,
        source: None,
        status: None,
        approved_by: None,
        approved_at: None,
    };
    let fields: &'static [&'static str] = match input {
        PersonnelCommand::Update {
            details, source, ..
        } => {
            if details.kind() != row.kind {
                return Err(conflict("인사기록 분류는 변경할 수 없습니다."));
            }
            patch.details = Some(json!(details));
            patch.source = Some(source);
            &["details", "source"]
        }
        PersonnelCommand::Approve { .. } => {
            patch.status = Some("APPROVED");
            patch.approved_by = Some(actor_id);
            patch.approved_at = Some(now);
            &["status"]
        }
        _ => {
            patch.status = Some("DISCARDED");
            &["status"]
        }
    };
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = row
        .row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    sqlx::query_file!(
        "src/personnel/sql/save/update.sql",
        row.id,
        patch.details,
        patch.source,
        patch.status,
        patch.approved_by,
        patch.approved_at,
        next,
        now
    )
    .execute(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(Change {
        id: row.id,
        employee_id,
        fields,
    })
}

/// 수정, 승인, 폐기가 바꾸는 열. `None`인 열은 그대로 둔다(update.sql).
struct Patch {
    details: Option<Value>,
    source: Option<&'static str>,
    status: Option<&'static str>,
    approved_by: Option<Uuid>,
    approved_at: Option<OffsetDateTime>,
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{PersonnelCommand, PersonnelQuery, has_id_number};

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

    /// `scripts/command-vectors.mjs personnel`이 TS 호출 지점(route.ts:35, service.ts:326)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("../kernel/tests/fixtures/command-vectors/personnel.json");
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0]["operation"], super::OPERATION);
        assert_eq!(operations[0]["rejectedVariants"], json!([]));
        let cases = operations[0]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 6);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let hashed = PersonnelCommand::parse(&case["body"]).unwrap().hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
    }

    /// `output/task-4.4/zod-vectors.ts`가 Node 24, Zod 4.6 `personnelCommand.safeParse`로 잰 출력과 오류.
    #[test]
    fn command_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/hr-personnel-zod.json");
        let cases = fixture["personnel"].as_array().unwrap();
        assert!(cases.len() > 80);
        let mut passed = 0;
        for case in cases {
            let input = &case["input"];
            match PersonnelCommand::parse(input) {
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
        assert!(passed > 10);
    }

    /// 같은 도구가 `personnelQuery.safeParse(검색 조건 객체)`로 잰 출력과 오류.
    #[test]
    fn query_matches_zod_vectors() {
        let fixture = fixture("tests/fixtures/hr-personnel-zod.json");
        let cases = fixture["personnelQuery"].as_array().unwrap();
        assert!(cases.len() > 20);
        for case in cases {
            let input = case["input"].as_object().unwrap();
            let query: String = form_urlencoded::Serializer::new(String::new())
                .extend_pairs(input.iter().map(|(k, v)| (k, v.as_str().unwrap())))
                .finish();
            match PersonnelQuery::parse(Some(&query)) {
                Ok(parsed) => assert_eq!(
                    command::stringify(&serde_json::to_value(parsed).unwrap()),
                    case["serialized"],
                    "{query}"
                ),
                Err(problem) => assert_eq!(issues(&problem), case["issues"], "{query}"),
            }
        }
    }

    /// JS `/(?<!\d)\d{6}[- ]?\d{7}(?!\d)/`와 같은 판정(Node 24에서 잰 값).
    #[test]
    fn id_number_matches_js_regex() {
        for text in [
            "9001011234567",
            "900101-1234567",
            "900101 1234567",
            "a9001011234567b",
            "x 900101-1234567 y",
            "12 900101-1234567",
        ] {
            assert!(has_id_number(text), "{text}");
        }
        for text in [
            "90010112345678",
            "19001011234567",
            "900101--1234567",
            "9001011-1234567",
            "900101-12345678",
            "900101_1234567",
            "900101\t1234567",
            "١٢٣٤٥٦١٢٣٤٥٦٧",
            "",
        ] {
            assert!(!has_id_number(text), "{text}");
        }
    }
}

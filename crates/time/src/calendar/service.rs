//! 조직 근무 달력 조회와 저장. TS `readWorkCalendar`, `saveWorkCalendar`(attendance/calendar.ts).

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    http::search_params,
    time::{business_date, iso_date, server_time},
    validate::{Fields, expect_object, parse_id},
    version, write,
};
use ax_rules::{day_work::month_end, national_holidays::MANUAL_SOURCE};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;

use super::{Org, access, missing, scope_orgs, work_date, work_month};
use crate::{
    policy,
    schedule::{WorkCalendarDay, load_work_calendar, lock_work_calendar},
};

const OPERATION: &str = "attendance.calendar.save";

fn work_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "WORK_CONFLICT")
}

// `WorkCalendar`(contracts/day-work.ts). OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는 문서 주석을
// 쓰지 않는다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkCalendar {
    #[schema(format = Uuid, required = true)]
    org_id: Option<String>,
    organizations: Vec<Org>,
    days: Vec<WorkCalendarDay>,
    closed: bool,
}

/// `z.object({ orgId: z.uuid().optional(), month: workCalendarMonth.optional() })
/// .parse(Object.fromEntries(searchParams))`. 같은 이름이 여러 번 오면 마지막 값이고 정의 밖 키는 버린다.
/// 실패하면 Zod 세부가 있는 422다.
fn parse_query(query: Option<&str>) -> Result<(Option<String>, Option<String>), ApiProblem> {
    let object = search_params(query);
    let mut f = Fields::new(&object);
    let org_id = f.optional_uuid("orgId");
    let month = if object.contains_key("month") {
        work_month(&mut f, "month").map(Some)
    } else {
        Some(None)
    };
    f.finish(|| Some((org_id?, month?)))
}

/// TS `readWorkCalendar`: 읽기 전용 REPEATABLE READ 트랜잭션에서 계정 재확인(잠금 없음), 관리 범위, 조회 조건
/// 422, 범위 밖 조직 404, 조직 목록, 대상 조직, 그 달 달력과 마감 여부 순서다.
pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<WorkCalendar, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, session, policy).await?;
    let scope = access(session, &current)?;
    let (requested, month) = parse_query(query)?;
    if requested
        .as_deref()
        .is_some_and(|raw| !scope.all && scope.is_other(raw))
    {
        return Err(missing());
    }
    let organizations = scope_orgs(&mut tx, &scope).await?;
    let org_id = requested
        .or_else(|| scope.org_id.map(|id| id.to_string()))
        .or_else(|| organizations.first().map(|org| org.id.to_string()));
    let Some(org_id) = org_id else {
        tx.commit().await.map_err(|error| db_error(&error))?;
        return Ok(WorkCalendar {
            org_id: None,
            organizations,
            days: Vec::new(),
            closed: false,
        });
    };
    // TS는 `org.id === orgId`로 DB 소문자 문자열과 비교한다(대문자 원문은 404).
    let Some(org) = organizations
        .iter()
        .find(|org| org.id.to_string() == org_id)
        .map(|org| org.id)
    else {
        return Err(missing());
    };
    let month = match month {
        Some(month) => month,
        None => {
            let today = iso_date(business_date(server_time(&mut tx).await?));
            today.get(..7).unwrap_or_default().to_owned()
        }
    };
    let start = format!("{month}-01");
    let days = load_work_calendar(&mut tx, org, &start, &month_end(&start)).await?;
    let closed = has_closure(&mut tx, org, &month).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(WorkCalendar {
        org_id: Some(org_id),
        organizations,
        days,
        closed,
    })
}

/// TS `hasClosure`: 그 달에 마감한 근태가 있는지.
async fn has_closure(tx: &mut Tx, org: uuid::Uuid, month: &str) -> Result<bool, ApiProblem> {
    let row = sqlx::query_scalar!(
        "SELECT month FROM day_work_closures WHERE org_id = $1 AND month = $2 LIMIT 1",
        org,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(row.is_some())
}

// `workCalendarCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서와 같아 그대로 해시 입력이 된다
// (calendar.ts:112-118 `command(..., input, ...)`). UUID는 원문 문자열, 이름은 trim한 값이다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WorkCalendarCommand {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(format = Uuid)]
    org_id: String,
    #[schema(format = Date)]
    date: String,
    #[schema(pattern = "^(HOLIDAY|WORKDAY)$")]
    kind: String,
    #[schema(min_length = 1, max_length = 120)]
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1, nullable = false)]
    row_version: Option<i64>,
}

impl WorkCalendarCommand {
    /// `workCalendarCommand.parse`. 실패하면 Zod 세부가 있는 422다(calendar.ts:102, 계정 확인 전).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let org_id = f.uuid("orgId");
        let date = work_date(&mut f, "date");
        let kind = f.one_of("kind", &["HOLIDAY", "WORKDAY"]);
        let name = f.trimmed("name", 1, 120);
        let row_version = if object.contains_key("rowVersion") {
            f.int("rowVersion", 1.0, None).map(Some)
        } else {
            Some(None)
        };
        f.strict(&["requestId", "orgId", "date", "kind", "name", "rowVersion"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                org_id: org_id?,
                date: date?,
                kind: kind?.to_owned(),
                name: name?,
                row_version: row_version?,
            })
        })
    }

    pub(super) fn hash_input(&self) -> Value {
        // 문자열과 정수만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// TS `saveWorkCalendar`: `approvalWrite` 안에서 관리 범위, 범위 밖 조직 404, 조직 존재, 달력 잠금
/// (`work-calendar:<요청 원문 orgId>`), 멱등 `command()` 순서로 본다.
pub(super) async fn save(
    pool: &PgPool,
    session: &Actor,
    input: WorkCalendarCommand,
) -> Result<Value, ApiProblem> {
    let payload = input.hash_input();
    write::authorized_write(
        pool,
        session,
        policy,
        OPERATION,
        &[],
        |mut tx, current| async move {
            let prepared = prepare(&mut tx, session, &current, &input).await;
            let org = match prepared {
                Ok(org) => org,
                Err(problem) => return (tx, Err(problem)),
            };
            let (current, input) = (&current, &input);
            command::run(
                tx,
                current,
                OPERATION,
                &input.request_id,
                &payload,
                &["orgId", "date", "kind", "name", "rowVersion"],
                |mut tx| async move {
                    let result = execute(&mut tx, current, input, org).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn prepare(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    input: &WorkCalendarCommand,
) -> Result<uuid::Uuid, ApiProblem> {
    let scope = access(session, current)?;
    if !scope.all && scope.is_other(&input.org_id) {
        return Err(missing());
    }
    let org = sqlx::query_scalar!(
        "SELECT id FROM organizations WHERE id = $1",
        parse_id(&input.org_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(missing)?;
    lock_work_calendar(tx, &input.org_id).await?;
    Ok(org)
}

async fn execute(
    tx: &mut Tx,
    current: &Actor,
    input: &WorkCalendarCommand,
    org: uuid::Uuid,
) -> Result<Value, ApiProblem> {
    if has_closure(tx, org, input.date.get(..7).unwrap_or_default()).await? {
        return Err(work_conflict(
            "이미 마감한 근태가 있는 월의 달력은 바꿀 수 없습니다.",
        ));
    }
    let leave = sqlx::query_scalar!(
        "SELECT id FROM leave_requests
         WHERE org_id = $1 AND leave_date = $2::text::date AND status IN ('PENDING', 'APPROVED')
         LIMIT 1",
        org,
        input.date
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if leave.is_some() {
        return Err(work_conflict(
            "신청 또는 승인된 휴가가 있는 날짜의 달력은 바꿀 수 없습니다.",
        ));
    }
    let existing = sqlx::query!(
        "SELECT id, row_version FROM work_calendar_days WHERE org_id = $1 AND date = $2::text::date",
        org,
        input.date
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if existing.as_ref().map(|row| i64::from(row.row_version)) != input.row_version {
        return Err(work_conflict("달력 항목이 변경됐습니다. 다시 조회하세요."));
    }
    let saved = match existing {
        Some(row) => sqlx::query!(
            "UPDATE work_calendar_days
             SET kind = $2, name = $3, saved_by = $4, source = $5, row_version = $6
             WHERE id = $1 RETURNING id, row_version",
            row.id,
            input.kind,
            input.name,
            current.actor_id,
            MANUAL_SOURCE,
            version::next(row.row_version)?
        )
        .fetch_one(&mut **tx)
        .await
        .map(|row| (row.id, row.row_version)),
        None => sqlx::query!(
            "INSERT INTO work_calendar_days (kind, name, saved_by, source, org_id, date)
             VALUES ($1, $2, $3, $4, $5, $6::text::date) RETURNING id, row_version",
            input.kind,
            input.name,
            current.actor_id,
            MANUAL_SOURCE,
            org,
            input.date
        )
        .fetch_one(&mut **tx)
        .await
        .map(|row| (row.id, row.row_version)),
    }
    .map_err(|error| db_error(&error))?;
    Ok(json!({ "id": saved.0, "rowVersion": saved.1 }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use ax_kernel::{ApiProblem, command};
    use serde_json::{Value, json};

    use super::{WorkCalendarCommand, parse_query};

    fn fixture(name: &str) -> Value {
        let text = match name {
            "zod" => include_str!("../../tests/fixtures/time-zod.json"),
            _ => include_str!("../../../kernel/tests/fixtures/command-vectors/attendance.json"),
        };
        serde_json::from_str(text).unwrap()
    }

    fn issues(problem: &ApiProblem) -> Value {
        Value::Array(
            problem
                .issues
                .as_deref()
                .unwrap()
                .iter()
                .map(|issue| json!({ "path": issue["path"], "message": issue["message"] }))
                .collect(),
        )
    }

    /// `scripts/command-vectors.mjs attendance`가 TS 호출 지점(calendar.ts:102-119)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture = fixture("command");
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == super::OPERATION)
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let hashed = WorkCalendarCommand::parse(&case["body"])
                .unwrap()
                .hash_input();
            assert_eq!(
                command::stringify(&hashed),
                case["serialized"],
                "{}",
                case["name"]
            );
            assert_eq!(command::digest(&hashed), case["sha256"], "{}", case["name"]);
        }
    }

    /// `scripts/time-zod-vectors.ts`가 Node에서 잰 `workCalendarCommand.safeParse` 결과와 이슈 순서.
    #[test]
    fn command_matches_zod() {
        for case in fixture("zod")["calendar"].as_array().unwrap() {
            let parsed = WorkCalendarCommand::parse(&case["input"]);
            match case.get("serialized") {
                Some(serialized) => assert_eq!(
                    command::stringify(&parsed.unwrap().hash_input()),
                    serialized.as_str().unwrap(),
                    "{case}"
                ),
                None => assert_eq!(issues(&parsed.unwrap_err()), case["issues"], "{case}"),
            }
        }
    }

    /// 조회 조건(`Object.fromEntries(searchParams)`)의 Zod 결과.
    #[test]
    fn query_matches_zod() {
        for case in fixture("zod")["calendarQuery"].as_array().unwrap() {
            let query: String = case["input"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(key, value)| {
                    format!("{key}={}", crate::calendar::encode(value.as_str().unwrap()))
                })
                .collect::<Vec<_>>()
                .join("&");
            let parsed = parse_query(Some(&query));
            match case.get("output") {
                Some(output) => {
                    let (org_id, month) = parsed.unwrap();
                    assert_eq!(output["orgId"].as_str(), org_id.as_deref(), "{case}");
                    assert_eq!(output["month"].as_str(), month.as_deref(), "{case}");
                }
                None => assert_eq!(issues(&parsed.unwrap_err()), case["issues"], "{case}"),
            }
        }
        assert_eq!(
            parse_query(Some("month=2024-13&month=2024-02")).unwrap(),
            (None, Some("2024-02".to_owned()))
        );
    }
}

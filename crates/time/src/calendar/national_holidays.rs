//! 국가 공휴일 반영 미리보기와 반영. TS `packages/server/attendance/national-holidays.ts`.

use std::collections::BTreeSet;

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    http::search_params,
    validate::{Fields, expect_object, js_number_value},
    write,
};
use ax_rules::national_holidays::{
    Block, CalendarMarkSource, DATASET_VERSION, DATASET_YEARS, NationalHoliday, NationalHolidayRow,
    NationalHolidayYear, Status, classify_national_holidays, national_holidays,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{Org, access, missing, scope_orgs};
use crate::{policy, schedule::lock_work_calendar};

const OPERATION: &str = "attendance.calendar.national";

fn work_conflict(message: &str) -> ApiProblem {
    ApiProblem::conflict(message, "WORK_CONFLICT")
}

// `NationalHolidayPreviewRow`(contracts/national-holidays.ts): `{ orgId, orgName, ...row }`. OpenAPI 계약에
// 설명이 들어가지 않도록 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PreviewRow {
    org_id: Uuid,
    org_name: String,
    #[serde(flatten)]
    row: NationalHolidayRow,
}

// 상태별 건수(`Record<NationalHolidayStatus, number>`, `nationalHolidayStatuses` 순서).
#[derive(Debug, Clone, Default, Serialize, ToSchema)]
#[serde(rename_all = "UPPERCASE")]
pub(super) struct Counts {
    add: i64,
    exists: i64,
    conflict: i64,
    blocked: i64,
    stale: i64,
}

impl Counts {
    fn count(&mut self, status: Status) {
        let slot = match status {
            Status::Add => &mut self.add,
            Status::Exists => &mut self.exists,
            Status::Conflict => &mut self.conflict,
            Status::Blocked => &mut self.blocked,
            Status::Stale => &mut self.stale,
        };
        *slot += 1;
    }
}

// `NationalHolidayPreview`(contracts/national-holidays.ts). 키 순서는 TS 응답 객체 순서다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NationalHolidayPreview {
    dataset_version: &'static str,
    year: i64,
    years: Vec<i64>,
    gaps: Vec<String>,
    #[schema(format = Uuid, required = true)]
    org_id: Option<String>,
    organizations: Vec<Org>,
    rows: Vec<PreviewRow>,
    counts: Counts,
    version: String,
}

/// `z.coerce.number().int().min(1900).max(9998)`. 값은 JS `Number(value)`로 바꾼다(키가 없으면 NaN).
fn year(f: &mut Fields<'_>, object: &serde_json::Map<String, Value>) -> Option<i64> {
    let value = js_number_value(object.get("year"));
    f.checked_int("year", value, 1900.0, Some(9998.0))
}

/// `nationalHolidayQuery.parse(Object.fromEntries(searchParams))`. 같은 이름이 여러 번 오면 마지막 값이다.
/// 실패하면 Zod 세부가 있는 422다.
fn parse_query(query: Option<&str>) -> Result<(i64, Option<String>), ApiProblem> {
    let object = search_params(query);
    let mut f = Fields::new(&object);
    let year = year(&mut f, &object);
    let org_id = f.optional_uuid("orgId");
    f.strict(&["year", "orgId"]);
    f.finish(|| Some((year?, org_id?)))
}

/// TS `yearData`: 데이터셋에 없는 연도는 422다.
fn year_data(year: i64) -> Result<NationalHolidayYear, ApiProblem> {
    national_holidays(year)
        .ok_or_else(|| ApiProblem::invalid("해당 연도의 국가 공휴일 데이터가 없습니다."))
}

/// TS `targets`: 관리 범위, 범위 밖 조직 404, 범위 조직 목록, 대상 조직(요청 원문과 DB 소문자 문자열 비교) 순서다.
async fn targets(
    tx: &mut Tx,
    session: &Actor,
    current: &Actor,
    org_id: Option<&str>,
) -> Result<(Vec<Org>, Vec<Org>), ApiProblem> {
    let scope = access(session, current)?;
    if org_id.is_some_and(|raw| !scope.all && scope.is_other(raw)) {
        return Err(missing());
    }
    let organizations = scope_orgs(tx, &scope).await?;
    let orgs: Vec<Org> = match org_id {
        Some(raw) => organizations
            .iter()
            .filter(|org| org.id.to_string() == raw)
            .cloned()
            .collect(),
        None => organizations.clone(),
    };
    if org_id.is_some() && orgs.is_empty() {
        return Err(missing());
    }
    Ok((organizations, orgs))
}

/// TS `classify`: 명시 항목, 근태 마감, 급여 확정, 휴가 신청을 같은 트랜잭션에서 읽어 조직 순서대로 분류한다.
async fn classify(
    tx: &mut Tx,
    orgs: &[Org],
    year: i64,
    holidays: &[NationalHoliday],
) -> Result<(Vec<PreviewRow>, Counts), ApiProblem> {
    let mut counts = Counts::default();
    if orgs.is_empty() {
        return Ok((Vec::new(), counts));
    }
    let ids: Vec<Uuid> = orgs.iter().map(|org| org.id).collect();
    let months = format!("{year}-%");
    let marks = sqlx::query!(
        r#"SELECT org_id, date::text AS "date!", kind, name, source FROM work_calendar_days
           WHERE org_id = ANY($1) AND date >= $2::text::date AND date <= $3::text::date
           ORDER BY date"#,
        &ids,
        format!("{year}-01-01"),
        format!("{year}-12-31")
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let closed: BTreeSet<(Uuid, String)> = sqlx::query!(
        "SELECT DISTINCT org_id, month FROM day_work_closures WHERE org_id = ANY($1) AND month LIKE $2",
        &ids,
        months
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .into_iter()
    .map(|row| (row.org_id, row.month))
    .collect();
    let paid: BTreeSet<(Uuid, String)> = sqlx::query!(
        "SELECT DISTINCT org_id, month FROM payroll_runs
         WHERE org_id = ANY($1) AND month LIKE $2 AND finalized_at IS NOT NULL",
        &ids,
        months
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .into_iter()
    .map(|row| (row.org_id, row.month))
    .collect();
    let on_leave: BTreeSet<(Uuid, String)> = if holidays.is_empty() {
        BTreeSet::new()
    } else {
        let dates: Vec<String> = holidays.iter().map(|h| h.date.clone()).collect();
        sqlx::query!(
            r#"SELECT DISTINCT org_id, leave_date::text AS "date!" FROM leave_requests
               WHERE org_id = ANY($1) AND leave_date = ANY($2::text[]::date[])
                 AND status IN ('PENDING', 'APPROVED')"#,
            &ids,
            &dates
        )
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .into_iter()
        .map(|row| (row.org_id, row.date))
        .collect()
    };
    let mut rows = Vec::new();
    for org in orgs {
        let own: Vec<CalendarMarkSource> = marks
            .iter()
            .filter(|mark| mark.org_id == org.id)
            .map(|mark| CalendarMarkSource {
                date: mark.date.clone(),
                kind: mark.kind.clone(),
                name: mark.name.clone(),
                source: mark.source.clone(),
            })
            .collect();
        let classified = classify_national_holidays(holidays, &own, |date| {
            let month = date.get(..7).unwrap_or_default().to_owned();
            let mut reasons = Vec::new();
            if closed.contains(&(org.id, month.clone())) {
                reasons.push(Block::Closed);
            }
            if paid.contains(&(org.id, month)) {
                reasons.push(Block::Payroll);
            }
            if on_leave.contains(&(org.id, date.to_owned())) {
                reasons.push(Block::Leave);
            }
            reasons
        });
        rows.extend(classified.into_iter().map(|row| PreviewRow {
            org_id: org.id,
            org_name: org.name.clone(),
            row,
        }));
    }
    for row in &rows {
        counts.count(row.row.status);
    }
    Ok((rows, counts))
}

/// TS `previewVersion`: `digest({ datasetVersion, year, rows })`.
fn preview_version(year: i64, rows: &[PreviewRow]) -> Result<String, ApiProblem> {
    let rows = serde_json::to_value(rows).map_err(|_| ApiProblem::internal())?;
    Ok(command::digest(
        &json!({ "datasetVersion": DATASET_VERSION, "year": year, "rows": rows }),
    ))
}

/// TS `previewNationalHolidays`: 읽기 전용 REPEATABLE READ 트랜잭션에서 계정 재확인(잠금 없음), 조회 조건 422,
/// 관리 범위와 대상 조직, 연도 데이터 422, 분류 순서다.
pub(super) async fn preview(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<NationalHolidayPreview, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, session, policy).await?;
    let (year, org_id) = parse_query(query)?;
    let (organizations, orgs) = targets(&mut tx, session, &current, org_id.as_deref()).await?;
    let data = year_data(year)?;
    let (rows, counts) = classify(&mut tx, &orgs, year, &data.holidays).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let version = preview_version(year, &rows)?;
    Ok(NationalHolidayPreview {
        dataset_version: DATASET_VERSION,
        year,
        years: DATASET_YEARS.to_vec(),
        gaps: data.gaps,
        org_id,
        organizations,
        rows,
        counts,
        version,
    })
}

// `nationalHolidayCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서와 같아 그대로 해시 입력이 된다
// (national-holidays.ts:200-206 `command(..., input, ...)`). UUID는 원문 문자열, 연도는 JS `Number`로 바꾼 값이다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct NationalHolidayCommand {
    #[schema(format = Uuid)]
    request_id: String,
    #[schema(minimum = 1900, maximum = 9998)]
    year: i64,
    #[schema(format = Uuid, required = true)]
    org_id: Option<String>,
    #[schema(min_length = 1, max_length = 40)]
    dataset_version: String,
    #[schema(min_length = 64, max_length = 64)]
    version: String,
}

impl NationalHolidayCommand {
    /// `nationalHolidayCommand.parse`. 실패하면 Zod 세부가 있는 422다(national-holidays.ts:194, 계정 확인 전).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let year = year(&mut f, object);
        let org_id = match object.get("orgId") {
            Some(Value::Null) => Some(None),
            _ => f.uuid("orgId").map(Some),
        };
        let dataset_version = f.sized("datasetVersion", 1, 40).map(str::to_owned);
        let version = f.exact("version", 64).map(str::to_owned);
        f.strict(&["requestId", "year", "orgId", "datasetVersion", "version"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                year: year?,
                org_id: org_id?,
                dataset_version: dataset_version?,
                version: version?,
            })
        })
    }

    pub(super) fn hash_input(&self) -> Value {
        // 문자열, 정수, null만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// TS `applyNationalHolidays`: `approvalWrite` 안에서 관리 범위와 대상 조직, 연도 데이터 422, 대상 조직 달력
/// 잠금(id 문자열순), 멱등 `command()` 안에서 데이터셋 버전 409, 재분류와 미리보기 버전 409, ADD 항목 추가 순서다.
pub(super) async fn apply(
    pool: &PgPool,
    session: &Actor,
    input: NationalHolidayCommand,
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
            let (orgs, data) = match prepared {
                Ok(prepared) => prepared,
                Err(problem) => return (tx, Err(problem)),
            };
            let (current, input, orgs, data) = (&current, &input, &orgs, &data);
            command::run(
                tx,
                current,
                OPERATION,
                &input.request_id,
                &payload,
                &["orgId", "date", "kind", "name", "source"],
                |mut tx| async move {
                    let result = execute(&mut tx, current, input, orgs, data).await;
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
    input: &NationalHolidayCommand,
) -> Result<(Vec<Org>, NationalHolidayYear), ApiProblem> {
    let (_, orgs) = targets(tx, session, current, input.org_id.as_deref()).await?;
    let data = year_data(input.year)?;
    let mut ids: Vec<String> = orgs.iter().map(|org| org.id.to_string()).collect();
    ids.sort();
    for id in &ids {
        lock_work_calendar(tx, id).await?;
    }
    Ok((orgs, data))
}

async fn execute(
    tx: &mut Tx,
    current: &Actor,
    input: &NationalHolidayCommand,
    orgs: &[Org],
    data: &NationalHolidayYear,
) -> Result<Value, ApiProblem> {
    if input.dataset_version != DATASET_VERSION {
        return Err(work_conflict(
            "국가 공휴일 데이터 버전이 바뀌었습니다. 다시 미리 보세요.",
        ));
    }
    let (rows, counts) = classify(tx, orgs, input.year, &data.holidays).await?;
    if preview_version(input.year, &rows)? != input.version {
        return Err(work_conflict(
            "미리 본 뒤 달력이 바뀌었습니다. 다시 미리 보세요.",
        ));
    }
    let additions: Vec<&PreviewRow> = rows
        .iter()
        .filter(|row| row.row.status == Status::Add)
        .collect();
    let mark_ids = if additions.is_empty() {
        Vec::new()
    } else {
        let org_ids: Vec<Uuid> = additions.iter().map(|row| row.org_id).collect();
        let dates: Vec<String> = additions.iter().map(|row| row.row.date.clone()).collect();
        let names: Vec<String> = additions.iter().map(|row| row.row.name.clone()).collect();
        sqlx::query_scalar!(
            "INSERT INTO work_calendar_days (org_id, date, kind, name, source, saved_by)
             SELECT org_id, date::date, 'HOLIDAY', name, $4, $5
             FROM UNNEST($1::uuid[], $2::text[], $3::text[]) WITH ORDINALITY AS t(org_id, date, name, n)
             ORDER BY n
             RETURNING id",
            &org_ids,
            &dates,
            &names,
            DATASET_VERSION,
            current.actor_id
        )
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
    };
    Ok(json!({
        "id": input.request_id,
        "datasetVersion": DATASET_VERSION,
        "counts": counts,
        "markIds": mark_ids,
    }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use ax_kernel::{ApiProblem, command};
    use serde_json::{Value, json};

    use super::{NationalHolidayCommand, parse_query};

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

    fn zod() -> Value {
        serde_json::from_str(include_str!("../../tests/fixtures/time-zod.json")).unwrap()
    }

    /// `scripts/command-vectors.mjs attendance`가 TS 호출 지점(national-holidays.ts:194-207)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/attendance.json"
        ))
        .unwrap();
        let op = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == super::OPERATION)
            .unwrap();
        let cases = op["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let hashed = NationalHolidayCommand::parse(&case["body"])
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

    /// `scripts/time-zod-vectors.ts`가 Node에서 잰 `nationalHolidayCommand.safeParse` 결과와 이슈 순서.
    #[test]
    fn command_matches_zod() {
        for case in zod()["holidayCommand"].as_array().unwrap() {
            let parsed = NationalHolidayCommand::parse(&case["input"]);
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
        for case in zod()["holidayQuery"].as_array().unwrap() {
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
                    let (year, org_id) = parsed.unwrap();
                    assert_eq!(output["year"].as_i64(), Some(year), "{case}");
                    assert_eq!(output["orgId"].as_str(), org_id.as_deref(), "{case}");
                }
                None => assert_eq!(issues(&parsed.unwrap_err()), case["issues"], "{case}"),
            }
        }
    }
}

//! 팀 근태. TS `readTeamAttendance`(attendance/service.ts:247-325).

use ax_kernel::{ApiProblem, actor::Actor, db::db_error, time::server_time, validate::js_number};
use ax_rules::attendance::AttendanceState;
use serde::Serialize;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{Punch, daily_rows, identity, period};

const SIZE: i64 = 25;

// `TeamAttendance`(contracts/attendance.ts). 키 순서는 TS 응답 객체 순서다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TeamAttendance {
    #[schema(format = Date)]
    date: String,
    organization: String,
    page: i64,
    has_next: bool,
    rows: Vec<TeamRow>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TeamRow {
    employee_no: String,
    name: String,
    #[schema(format = Date, required = true)]
    pending_date: Option<String>,
    state: AttendanceState,
    worked_minutes: i64,
    events: Vec<Punch>,
    carried_in: bool,
}

/// `z.coerce.number().int().min(1).max(100000).safeParse(rawPage ?? 1)`. 실패하면 Zod 세부 없이 422다.
fn page(raw: Option<&str>) -> Result<i64, ApiProblem> {
    let value = raw.map_or(1.0, js_number);
    if value.is_finite() && value.fract() == 0.0 && (1.0..=100_000.0).contains(&value) {
        // 1..=100000 범위의 정수다.
        #[allow(clippy::cast_possible_truncation)]
        Ok(value as i64)
    } else {
        Err(ApiProblem::invalid("페이지를 확인하세요."))
    }
}

struct Member {
    id: Uuid,
    employee_no: String,
    name: String,
}

/// TS `readTeamAttendance`: 페이지 422(트랜잭션 전), 읽기 전용 REPEATABLE READ 트랜잭션에서 계정과 사원 연결,
/// 날짜, 부서 이름, 사번순 25명(다음 쪽 확인용 1명 더), 처리 대기 정정의 가장 이른 날, 하루 집계 순서다.
pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    day: Option<&str>,
    raw_page: Option<&str>,
) -> Result<TeamAttendance, ApiProblem> {
    let page = page(raw_page)?;
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let (person, _) = identity(&mut tx, session, true, false).await?;
    let now = server_time(&mut tx).await?;
    let p = period(day, now)?;
    let organization = sqlx::query_scalar!(
        "SELECT name FROM organizations WHERE id = $1",
        person.org_id
    )
    .fetch_one(&mut *tx)
    .await
    .map_err(|error| db_error(&error))?;
    let mut members = sqlx::query_as!(
        Member,
        "SELECT id, employee_no, name FROM employees
         WHERE org_id = $1 AND deleted_at IS NULL
         ORDER BY employee_no, id LIMIT $2 OFFSET $3",
        person.org_id,
        SIZE + 1,
        (page - 1) * SIZE
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|error| db_error(&error))?;
    let has_next = i64::try_from(members.len()).unwrap_or(i64::MAX) > SIZE;
    members.truncate(usize::try_from(SIZE).unwrap_or_default());
    let ids: Vec<Uuid> = members.iter().map(|member| member.id).collect();
    let pending = if ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query!(
            r#"SELECT employee_id, min(day)::text AS "day!" FROM punch_corrections
               WHERE org_id = $1 AND status = 'pending' AND employee_id = ANY($2)
               GROUP BY employee_id"#,
            person.org_id,
            &ids
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?
    };
    let summaries = daily_rows(&mut tx, &ids, &p, Some(person.org_id)).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let rows = members
        .into_iter()
        .zip(summaries)
        .map(|(member, daily)| TeamRow {
            pending_date: pending
                .iter()
                .find(|row| row.employee_id == member.id)
                .map(|row| row.day.clone()),
            employee_no: member.employee_no,
            name: member.name,
            state: daily.state,
            worked_minutes: daily.worked_minutes,
            events: daily.events,
            carried_in: daily.carried_in,
        })
        .collect();
    Ok(TeamAttendance {
        date: p.date,
        organization,
        page,
        has_next,
        rows,
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use serde_json::Value;

    use super::page;

    /// `scripts/time-zod-vectors.ts`가 Node에서 잰 `z.coerce.number().int().min(1).max(100000)` 결과.
    #[test]
    fn page_matches_zod() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/time-zod.json")).unwrap();
        for case in fixture["page"].as_array().unwrap() {
            let raw = match &case["input"] {
                Value::String(text) => Some(text.clone()),
                Value::Number(number) => Some(number.to_string()),
                other => panic!("{other}"),
            };
            let parsed = page(raw.as_deref());
            match case.get("output") {
                Some(output) => assert_eq!(parsed.unwrap(), output.as_i64().unwrap(), "{case}"),
                None => assert_eq!(
                    parsed.unwrap_err().message,
                    "페이지를 확인하세요.",
                    "{case}"
                ),
            }
        }
        assert_eq!(page(None).unwrap(), 1);
    }
}

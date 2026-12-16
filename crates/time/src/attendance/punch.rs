//! 내 근태 조회와 타각. TS `readAttendance`, `recordPunch`(attendance/service.ts:166-246).

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    audit::{self, AuditEvent, AuditOutcome},
    db::{Tx, db_error},
    time::{js_iso_string, server_time},
    validate::{Fields, expect_object, parse_id},
};
use ax_rules::attendance::{AttendanceState, PunchKind, next_punches, state_after, unix_ms};
use serde::Serialize;
use serde_json::Value;
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{Punch, Row, daily_rows, dto, forbidden, identity, period};

// `MyAttendance`(contracts/attendance.ts). 키 순서는 TS 응답 객체 순서다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct MyAttendance {
    worked_minutes: i64,
    state: AttendanceState,
    events: Vec<Punch>,
    carried_in: bool,
    #[schema(format = Uuid, required = true)]
    previous_id: Option<String>,
    #[schema(format = Date)]
    date: String,
    #[schema(format = DateTime)]
    as_of: String,
    is_today: bool,
    can_punch: bool,
}

/// TS `readAttendance`: 읽기 전용 REPEATABLE READ 트랜잭션에서 계정과 사원 연결(잠금 없음), DB 시각, 날짜 순서로
/// 본다.
pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    day: Option<&str>,
) -> Result<MyAttendance, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let (person, _) = identity(&mut tx, session, false, false).await?;
    let now = server_time(&mut tx).await?;
    let p = period(day, now)?;
    let mut rows = daily_rows(&mut tx, &[person.id], &p, None).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    let daily = rows.pop().ok_or_else(ApiProblem::internal)?;
    Ok(MyAttendance {
        worked_minutes: daily.worked_minutes,
        state: daily.state,
        events: daily.events,
        carried_in: daily.carried_in,
        previous_id: daily.previous_id,
        date: p.date,
        as_of: js_iso_string(unix_ms(now)).ok_or_else(ApiProblem::internal)?,
        is_today: p.is_today,
        can_punch: person.status == "ACTIVE" && p.is_today,
    })
}

// `punchCommand.parse` 결과(contracts/attendance.ts). UUID는 원문 문자열이다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PunchCommand {
    #[schema(format = Uuid)]
    request_id: String,
    kind: PunchKind,
    #[schema(format = Uuid, required = true)]
    previous_id: Option<String>,
}

impl PunchCommand {
    /// `punchCommand.safeParse`. 실패하면 Zod 세부 없이 422 "타각 요청을 확인하세요."다(service.ts:188-189,
    /// 계정 확인 전).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid("타각 요청을 확인하세요.");
        let object = expect_object(body).map_err(|_| invalid())?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let kind = f
            .one_of("kind", &["IN", "BREAK", "RESUME", "OUT"])
            .and_then(PunchKind::parse);
        let previous_id = match object.get("previousId") {
            Some(Value::Null) => Some(None),
            _ => f.uuid("previousId").map(Some),
        };
        f.strict(&["requestId", "kind", "previousId"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                kind: kind?,
                previous_id: previous_id?,
            })
        })
        .map_err(|_| invalid())
    }
}

fn stale() -> ApiProblem {
    ApiProblem::conflict(
        "타각 상태가 변경되었습니다. 기록을 확인하고 다시 시도하세요.",
        "CONFLICT",
    )
}

/// 같은 요청 ID로 이미 저장한 타각(`attendance_punches` 행과 기록자).
struct Existing {
    row: Row,
    previous_id: Option<Uuid>,
    actor_id: Uuid,
}

/// TS `recordPunch`: 한 트랜잭션에서 계정 FOR SHARE와 사원 FOR UPDATE(identity), 같은 요청 ID 재생, 재직 상태,
/// 마지막 타각과 다음 타각 규칙, DB 시각 역행 검사, 저장과 성공 감사 순서로 본다. actor 잠금과 실패 감사는 없다.
/// 같은 사원의 타각은 사원 행 잠금으로 직렬화되어 (사원, 요청 ID) 중복 저장은 일어나지 않는다. 일어나면 TS처럼
/// DB 오류(500)다.
pub(super) async fn record(
    pool: &PgPool,
    session: &Actor,
    cmd: PunchCommand,
) -> Result<Punch, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    let punch = punch(&mut tx, session, &cmd).await?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(punch)
}

async fn punch(tx: &mut Tx, session: &Actor, cmd: &PunchCommand) -> Result<Punch, ApiProblem> {
    let (person, actor_id) = identity(tx, session, false, true).await?;
    let request_id = parse_id(&cmd.request_id)?;
    let existing = sqlx::query!(
        "SELECT employee_id, org_id, request_id, kind, at, correction_id, previous_id, actor_id
         FROM attendance_punches WHERE employee_id = $1 AND request_id = $2",
        person.id,
        request_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .map(|row| Existing {
        row: Row {
            employee_id: row.employee_id,
            org_id: row.org_id,
            request_id: row.request_id,
            kind: row.kind,
            at: row.at,
            correction_id: row.correction_id,
        },
        previous_id: row.previous_id,
        actor_id: row.actor_id,
    });
    if let Some(existing) = existing {
        // TS는 DB 소문자 문자열과 요청 원문을 문자열로 비교한다(대문자 previousId 재생은 409).
        if existing.row.kind != cmd.kind.as_str()
            || existing.previous_id.map(|id| id.to_string()) != cmd.previous_id
            || existing.actor_id != actor_id
        {
            return Err(stale());
        }
        return dto(&existing.row);
    }
    if person.status != "ACTIVE" {
        return Err(forbidden());
    }
    let last = sqlx::query!(
        "SELECT request_id, kind, at FROM attendance_punches WHERE employee_id = $1
         ORDER BY at DESC, seq DESC LIMIT 1",
        person.id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let last_kind = match &last {
        Some(row) => Some(PunchKind::parse(&row.kind).ok_or_else(ApiProblem::internal)?),
        None => None,
    };
    if last.as_ref().map(|row| row.request_id.to_string()) != cmd.previous_id
        || !next_punches(state_after(last_kind)).contains(&cmd.kind)
    {
        return Err(stale());
    }
    let at = server_time(tx).await?;
    if last.as_ref().is_some_and(|row| at < row.at) {
        return Err(stale());
    }
    let previous_id = cmd.previous_id.as_deref().map(parse_id).transpose()?;
    let row = sqlx::query_as!(
        Row,
        "INSERT INTO attendance_punches (request_id, kind, previous_id, at, employee_id, org_id, actor_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING employee_id, org_id, request_id, kind, at, correction_id",
        request_id,
        cmd.kind.as_str(),
        previous_id,
        at,
        person.id,
        person.org_id,
        actor_id
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let mut event = AuditEvent::new(session, "attendance.punch", AuditOutcome::Success);
    event.actor_id = Some(actor_id);
    event.subject_ids = vec![person.id.to_string(), row.request_id.to_string()];
    event.changed_fields = vec!["kind".to_owned(), "at".to_owned()];
    audit::write(tx, event).await?;
    dto(&row)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use serde_json::Value;

    use super::PunchCommand;

    /// `scripts/time-zod-vectors.ts`가 Node에서 잰 `punchCommand.safeParse` 성공 여부와 출력.
    #[test]
    fn parse_matches_zod() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/time-zod.json")).unwrap();
        for case in fixture["punch"].as_array().unwrap() {
            let parsed = PunchCommand::parse(&case["input"]);
            match case.get("serialized") {
                Some(serialized) => assert_eq!(
                    serde_json::to_string(&parsed.unwrap()).unwrap(),
                    serialized.as_str().unwrap(),
                    "{case}"
                ),
                None => {
                    let problem = parsed.unwrap_err();
                    assert_eq!(
                        (problem.status.as_u16(), problem.message.as_str()),
                        (422, "타각 요청을 확인하세요."),
                        "{case}"
                    );
                    assert!(problem.details.is_none() && problem.issues.is_none());
                }
            }
        }
    }
}

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    validate::parse_id,
    write::authorized_write,
};
use ax_rules::{attendance::parse_date, leave_accrual::calculate};
use serde_json::{Value, json};
use sqlx::{PgPool, types::Json};
use uuid::Uuid;

use super::{
    credits::reconcile_manual_credits,
    dto::{ApplyCommand, ReviewCommand},
    evidence::{Source, reconcile_attendance},
    service::{Employee, Snapshot, assessment, can_manage, denied, person},
};

const REVIEW: &str = "leave.statutory.review";
const APPLY: &str = "leave.statutory.apply";

fn changed() -> ApiProblem {
    ApiProblem::conflict(
        "연차 산정 근거가 변경되었습니다. 다시 조회하고 검토하세요.",
        "VERSION_CONFLICT",
    )
}

pub(super) async fn review(
    pool: &PgPool,
    session: &Actor,
    cmd: ReviewCommand,
) -> Result<Value, ApiProblem> {
    let id = parse_id(&cmd.employee_id)?;
    let payload = cmd.hash_input();
    authorized_write(
        pool,
        session,
        crate::policy,
        REVIEW,
        &[],
        |mut tx, actor| async move {
            if !can_manage(session, &actor) {
                return (tx, Err(denied()));
            }
            let employee = match person(&mut tx, id, None, true).await {
                Ok(person) => person,
                Err(problem) => return (tx, Err(problem)),
            };
            let actor_id = actor.actor_id;
            let evidence = &cmd;
            command::run(
                tx,
                &actor,
                REVIEW,
                &cmd.request_id,
                &payload,
                &[
                    "attendanceSources",
                    "eligibility",
                    "schedule",
                    "manualMatches",
                    "result",
                ],
                |mut tx| async move {
                    let result = save_review(&mut tx, actor_id, &employee, evidence).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save_review(
    tx: &mut Tx,
    actor: Uuid,
    employee: &Employee,
    evidence: &ReviewCommand,
) -> Result<Value, ApiProblem> {
    let source = assessment(
        tx,
        employee,
        parse_id(&evidence.policy_id)?,
        evidence.kind,
        evidence.cycle,
    )
    .await?;
    if source.version != evidence.version || source.existing.is_some() {
        return Err(changed());
    }
    let (months, sources) =
        reconcile_attendance(&source.recorded_months, evidence.attendance.as_ref())?;
    let mut input = source.input;
    // 미확정 월을 제외해 출근율의 분모가 빠진 상태에서 권리가 발생하지 않게 한다.
    input.months = months
        .into_iter()
        .zip(&sources)
        .filter_map(|(m, s)| (s.source != Source::Unconfirmed).then_some(m))
        .collect();
    input.eligibility = evidence.eligibility;
    input.schedule = evidence.schedule;
    input.review_conditions = evidence.review_conditions.clone();
    let result = calculate(&input);
    let total: i32 = evidence.manual_matches.iter().map(|m| m.minutes).sum();
    if result.minutes.is_some_and(|n| total > n) {
        return Err(ApiProblem::invalid(
            "기발생 수동 권리 대사 합계는 법정 산정 분수를 초과할 수 없습니다.",
        ));
    }
    let transfers = reconcile_manual_credits(&source.manual_grants, &evidence.manual_matches)?;
    let offset = total - transfers.iter().map(|m| m.transferred_minutes).sum::<i32>();
    let snapshot = json!({
        "kind": evidence.kind, "cycle": evidence.cycle, "evidence": evidence, "input": input,
        "result": result, "manualOffsetMinutes": offset, "manualTransfers": transfers, "attendanceSources": sources
    });
    let id = sqlx::query_scalar!(
        "INSERT INTO leave_accrual_reviews (employee_id,org_id,policy_id,version,snapshot,reviewed_by)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        employee.id, employee.org_id, source.policy.id, source.version, snapshot, actor
    ).fetch_one(&mut **tx).await.map_err(|e| db_error(&e))?;
    Ok(json!({"id": id, "version": source.version, "result": result}))
}

struct Review {
    id: Uuid,
    employee_id: Uuid,
    version: String,
    snapshot: Json<Snapshot>,
}

async fn apply_target(tx: &mut Tx, id: Uuid) -> Result<(Review, Employee), ApiProblem> {
    let row = sqlx::query_as!(Review,
        r#"SELECT id,employee_id,version,snapshot AS "snapshot: Json<Snapshot>" FROM leave_accrual_reviews WHERE id=$1"#, id
    ).fetch_optional(&mut **tx).await.map_err(|e| db_error(&e))?
        .ok_or_else(|| ApiProblem::not_found("저장한 연차 검토 결과를 찾을 수 없습니다."))?;
    let employee = person(tx, row.employee_id, None, true).await?;
    Ok((row, employee))
}

pub(super) async fn apply(
    pool: &PgPool,
    session: &Actor,
    cmd: ApplyCommand,
) -> Result<Value, ApiProblem> {
    let id = parse_id(&cmd.review_id)?;
    let payload = cmd.hash_input();
    authorized_write(
        pool,
        session,
        crate::policy,
        APPLY,
        &[],
        |mut tx, actor| async move {
            if !can_manage(session, &actor) {
                return (tx, Err(denied()));
            }
            let (review, employee) = match apply_target(&mut tx, id).await {
                Ok(target) => target,
                Err(problem) => return (tx, Err(problem)),
            };
            let actor_id = actor.actor_id;
            command::run(
                tx,
                &actor,
                APPLY,
                &cmd.request_id,
                &payload,
                &[
                    "reviewId",
                    "validFrom",
                    "validThrough",
                    "minutes",
                    "manualOffsetMinutes",
                ],
                |mut tx| async move {
                    let result =
                        save_entitlement(&mut tx, actor_id, &employee, &review, &cmd.version).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

async fn save_entitlement(
    tx: &mut Tx,
    actor: Uuid,
    employee: &Employee,
    review: &Review,
    version: &str,
) -> Result<Value, ApiProblem> {
    let snapshot = &review.snapshot.0;
    let evidence = &snapshot.evidence;
    let source = assessment(
        tx,
        employee,
        evidence.policy_id,
        evidence.kind,
        evidence.cycle,
    )
    .await?;
    if version != review.version || source.version != review.version || source.existing.is_some() {
        return Err(changed());
    }
    if !snapshot.eligible() {
        return Err(ApiProblem::invalid(
            "확정한 발생 조건과 증빙이 있는 연차만 반영할 수 있습니다.",
        ));
    }
    let result = &snapshot.result;
    let policy = source.policy;
    let through = result
        .valid_through
        .as_deref()
        .and_then(parse_date)
        .ok_or_else(ApiProblem::internal)?;
    let id = sqlx::query_scalar!(
        "INSERT INTO leave_statutory_entitlements
            (employee_id,org_id,review_id,kind,policy_code,period_start,period_end,valid_from,
             valid_through,minutes,manual_offset_minutes,posted_by)
         VALUES ($1,$2,$3,$4,$5,$6::text::date,$7::text::date,$8::text::date,$9,$10,$11,$12)
         ON CONFLICT DO NOTHING RETURNING id",
        employee.id,
        employee.org_id,
        review.id,
        result.kind.as_str(),
        policy.code,
        result.period_start,
        result.period_end,
        result.valid_from,
        through,
        result.minutes,
        snapshot.manual_offset_minutes,
        actor
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(changed)?;
    if !snapshot.manual_transfers.is_empty() {
        sqlx::query!(
            r#"INSERT INTO leave_statutory_manual_matches (entitlement_id,grant_id,minutes,transferred_minutes)
               SELECT $1,"grantId",minutes,"transferredMinutes"
               FROM jsonb_to_recordset($2::jsonb) AS m("grantId" uuid, minutes int, "transferredMinutes" int)"#,
            id, json!(snapshot.manual_transfers)
        ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
    }
    for year in policy.year + 1..=through.year() {
        sqlx::query!(
            "INSERT INTO leave_policies (year,code,name,unit) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING",
            year, policy.code, policy.name, policy.unit
        ).execute(&mut **tx).await.map_err(|e| db_error(&e))?;
    }
    Ok(json!({"id": id}))
}

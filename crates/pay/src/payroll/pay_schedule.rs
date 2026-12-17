//! 지급 기준 관리와 근무 달력 기반 지급일 제안. TS packages/server/payroll/pay-schedule.ts.
use super::access::{forbidden, manager_access, require_manager};
use crate::policy;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    command,
    db::{self, Tx, db_error},
    http::search_params,
    time::db_today,
    validate::{Fields, is_iso_date, optional, parse_id},
    write,
};
use ax_rules::day_work::{month_end, shift_day, weekday};
use ax_time::schedule::load_work_calendar;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct PayDateSuggestion {
    pub rule_id: Uuid,
    pub label: String,
    #[schema(format = Date)]
    pub base_date: String,
    #[schema(format = Date)]
    pub pay_date: String,
}

#[derive(Serialize, ToSchema)]
pub(super) struct PayScheduleOrg {
    id: Uuid,
    name: String,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PaySchedule {
    id: Uuid,
    label: String,
    effective_month: String,
    #[schema(required = true)]
    day: Option<i32>,
    month_offset: i32,
    adjustment: String,
    cancelled: bool,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct PayScheduleView {
    #[schema(format = Date)]
    today: String,
    #[schema(required = true)]
    org_id: Option<Uuid>,
    organizations: Vec<PayScheduleOrg>,
    can_write: bool,
    rules: Vec<PaySchedule>,
    #[schema(required = true)]
    suggestion: Option<PayDateSuggestion>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum PayScheduleCommand {
    #[serde(rename_all = "camelCase")]
    Create {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(required = true, format = Uuid)]
        previous_id: Option<String>,
        #[schema(pattern = "^(19|20)[0-9]{2}-(0[1-9]|1[0-2])$")]
        effective_month: String,
        #[schema(min_length = 1, max_length = 100)]
        label: String,
        #[schema(minimum = 0, maximum = 1)]
        month_offset: i32,
        #[schema(required = true, minimum = 1, maximum = 31)]
        day: Option<i32>,
        #[schema(pattern = "^(NONE|PREVIOUS|NEXT)$")]
        adjustment: String,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(format = Uuid)]
        id: String,
    },
}

pub(super) fn valid_month(month: &str) -> bool {
    ("1900-01"..="2099-12").contains(&month)
        && month.len() == 7
        && is_iso_date(&format!("{month}-01"))
}

impl PayScheduleCommand {
    fn validated(raw: &Value) -> Option<Self> {
        let obj = raw.as_object()?;
        let mut f = Fields::new(obj);
        let request_id = f.uuid("requestId")?;
        let org_id = f.uuid("orgId")?;
        let cmd = match raw["action"].as_str()? {
            "create" => {
                f.strict(&[
                    "action",
                    "requestId",
                    "orgId",
                    "previousId",
                    "effectiveMonth",
                    "label",
                    "monthOffset",
                    "day",
                    "adjustment",
                ]);
                let previous_id =
                    optional(!obj.get("previousId")?.is_null(), || f.uuid("previousId"))?;
                let day = optional(!obj.get("day")?.is_null(), || {
                    f.int("day", 1., Some(31.)).map(|n| n as i32)
                })?;
                let effective_month = f.string("effectiveMonth")?;
                if !valid_month(effective_month) {
                    return None;
                }
                Self::Create {
                    request_id,
                    org_id,
                    previous_id,
                    effective_month: effective_month.to_owned(),
                    label: f.trimmed("label", 1, 100)?,
                    month_offset: f.int("monthOffset", 0., Some(1.))? as i32,
                    day,
                    adjustment: f
                        .one_of("adjustment", &["NONE", "PREVIOUS", "NEXT"])?
                        .to_owned(),
                }
            }
            "cancel" => {
                f.strict(&["action", "requestId", "orgId", "id"]);
                Self::Cancel {
                    request_id,
                    org_id,
                    id: f.uuid("id")?,
                }
            }
            _ => return None,
        };
        (!f.failed()).then_some(cmd)
    }
    fn hash_input(&self) -> Value {
        json!(self)
    }
    fn metadata(&self) -> (&'static str, &str, &str, &'static [&'static str]) {
        match self {
            Self::Create {
                request_id, org_id, ..
            } => (
                "payroll.schedule.create",
                request_id,
                org_id,
                &[
                    "effectiveMonth",
                    "day",
                    "monthOffset",
                    "adjustment",
                    "label",
                ],
            ),
            Self::Cancel {
                request_id, org_id, ..
            } => (
                "payroll.schedule.cancel",
                request_id,
                org_id,
                &["cancelledAt"],
            ),
        }
    }
}

fn missing() -> ApiProblem {
    ApiProblem::not_found("급여 처리 조직을 찾을 수 없습니다.")
}

fn scope(
    session: &Actor,
    current: &Actor,
    requested: Option<&str>,
) -> Result<Option<Uuid>, ApiProblem> {
    if !matches!(session.data_scope, DataScope::Org | DataScope::All) {
        return Err(forbidden());
    }
    if session.data_scope == DataScope::All && current.data_scope == DataScope::All {
        return Ok(None);
    }
    let org = current.org_id.ok_or_else(forbidden)?;
    if requested.is_some_and(|id| id != org.to_string()) {
        return Err(forbidden());
    }
    Ok(Some(org))
}

fn base_date(month: &str, offset: i32, day: Option<i32>) -> String {
    let end = month_end(&format!("{month}-01"));
    let end = if offset == 1 {
        month_end(&shift_day(&end, 1))
    } else {
        end
    };
    match day {
        None => end,
        Some(n) => format!("{}-{n:02}", &end[..7]).min(end),
    }
}

async fn adjusted(
    tx: &mut Tx,
    org_id: Uuid,
    base: &str,
    adjustment: &str,
) -> Result<String, ApiProblem> {
    let direction = match adjustment {
        "NONE" => return Ok(base.to_owned()),
        "PREVIOUS" => -1,
        _ => 1,
    };
    let mut day = base.to_owned();
    loop {
        let limit = shift_day(&day, 13 * direction);
        let (from, to) = if direction > 0 {
            (&day, &limit)
        } else {
            (&limit, &day)
        };
        let marks = load_work_calendar(tx, org_id, from, to).await?;
        for _ in 0..14 {
            let working = match marks.iter().find(|m| m.date == day) {
                Some(mark) => mark.kind == "WORKDAY",
                None => matches!(weekday(&day), 1..=5),
            };
            if working {
                return Ok(day);
            }
            day = shift_day(&day, direction);
        }
    }
}

pub async fn read_pay_date_suggestion(
    tx: &mut Tx,
    org_id: Uuid,
    month: &str,
) -> Result<Option<PayDateSuggestion>, ApiProblem> {
    let rule = sqlx::query!(
        "SELECT id,label,month_offset,day,adjustment FROM pay_schedules
         WHERE org_id=$1 AND cancelled_at IS NULL AND effective_month<=$2 ORDER BY effective_month DESC LIMIT 1",
        org_id,
        month
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let Some(rule) = rule else { return Ok(None) };
    let base_date = base_date(month, rule.month_offset, rule.day);
    let pay_date = adjusted(tx, org_id, &base_date, &rule.adjustment).await?;
    Ok(Some(PayDateSuggestion {
        rule_id: rule.id,
        label: rule.label,
        base_date,
        pay_date,
    }))
}

pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<PayScheduleView, ApiProblem> {
    let invalid = || ApiProblem::invalid("조직과 조회 귀속월을 확인하세요.");
    let obj = search_params(query);
    let mut f = Fields::new(&obj);
    f.strict(&["orgId", "month"]);
    let requested = f.optional_uuid("orgId").ok_or_else(invalid)?;
    let month = obj.get("month").and_then(Value::as_str);
    if f.failed() || month.is_some_and(|m| !valid_month(m)) {
        return Err(invalid());
    }

    let mut tx = db::begin(pool).await.map_err(|e| db_error(&e))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
    let actor = write::approval_actor(&mut tx, session, policy).await?;
    let can_write = manager_access(session, &actor, false)?;
    let org = scope(session, &actor, requested.as_deref())?;
    let organizations = sqlx::query_as!(
        PayScheduleOrg,
        "SELECT id,name FROM organizations WHERE $1::uuid IS NULL OR id=$1 ORDER BY name,id",
        org
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|e| db_error(&e))?;
    let (_, today) = db_today(&mut tx).await?;
    let org_id = match requested {
        Some(id) => Some(
            organizations
                .iter()
                .find(|o| o.id.to_string() == id)
                .ok_or_else(missing)?
                .id,
        ),
        None => organizations.first().map(|o| o.id),
    };
    let (rules, suggestion) = if let Some(id) = org_id {
        let items = sqlx::query_as!(
            PaySchedule,
            r#"SELECT id,label,effective_month,day,month_offset,adjustment,cancelled_at IS NOT NULL AS "cancelled!"
               FROM pay_schedules WHERE org_id=$1 ORDER BY effective_month DESC,id DESC"#,
            id
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|e| db_error(&e))?;
        let suggestion =
            read_pay_date_suggestion(&mut tx, id, month.unwrap_or(&today[..7])).await?;
        (items, suggestion)
    } else {
        (vec![], None)
    };
    tx.commit().await.map_err(|e| db_error(&e))?;
    Ok(PayScheduleView {
        today,
        org_id,
        organizations,
        can_write,
        rules,
        suggestion,
    })
}

async fn apply(
    tx: &mut Tx,
    actor_id: Uuid,
    org_id: Uuid,
    cmd: &PayScheduleCommand,
) -> Result<Value, ApiProblem> {
    sqlx::query_scalar!(
        "SELECT id FROM organizations WHERE id=$1 FOR NO KEY UPDATE",
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?
    .ok_or_else(missing)?;
    let (now, today) = db_today(tx).await?;
    let current = &today[..7];
    let latest = sqlx::query!(
        "SELECT id,effective_month FROM pay_schedules
            WHERE org_id=$1 AND cancelled_at IS NULL ORDER BY effective_month DESC LIMIT 1",
        org_id
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|e| db_error(&e))?;
    let conflict = |message: &str| ApiProblem::conflict(message, "VERSION_CONFLICT");
    match cmd {
        PayScheduleCommand::Cancel { id, .. } => {
            let rule = latest
                .filter(|r| r.id.to_string() == *id && r.effective_month.as_str() > current)
                .ok_or_else(|| conflict("마지막 미래 지급 기준만 취소할 수 있습니다."))?;
            sqlx::query!(
                "UPDATE pay_schedules SET cancelled_at=$2,cancelled_by=$3 WHERE id=$1",
                rule.id,
                now,
                actor_id
            )
            .execute(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({"id":id}))
        }
        PayScheduleCommand::Create {
            previous_id,
            effective_month,
            label,
            month_offset,
            day,
            adjustment,
            ..
        } => {
            if latest.as_ref().map(|r| r.id.to_string()) != *previous_id {
                return Err(conflict("지급 기준이 변경되었습니다. 다시 조회하세요."));
            }
            if effective_month.as_str() < current
                || latest.is_some_and(|r| *effective_month <= r.effective_month)
            {
                return Err(ApiProblem::invalid(
                    "현재 귀속월 이후이면서 마지막 기준보다 늦은 적용 월을 선택하세요.",
                ));
            }
            let id = sqlx::query_scalar!(
                "INSERT INTO pay_schedules(org_id,created_by,effective_month,label,day,month_offset,adjustment)
                 VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
                org_id,
                actor_id,
                effective_month,
                label,
                *day,
                *month_offset,
                adjustment
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|e| db_error(&e))?;
            Ok(json!({"id":id}))
        }
    }
}

pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    raw: &Value,
) -> Result<Value, ApiProblem> {
    let cmd = PayScheduleCommand::validated(raw)
        .ok_or_else(|| ApiProblem::invalid("지급 기준의 조직, 적용 월과 지급일을 확인하세요."))?;
    let payload = cmd.hash_input();
    let (action, key, org, fields) = cmd.metadata();
    let cmd = &cmd;
    write::authorized_write(pool, session, policy, action, &[], |tx, actor| async move {
        let target = require_manager(session, &actor, true)
            .and_then(|()| scope(session, &actor, Some(org)))
            .and_then(|_| parse_id(org));
        let org_id = match target {
            Ok(org_id) => org_id,
            Err(e) => return (tx, Err(e)),
        };
        let actor_id = actor.actor_id;
        command::run(
            tx,
            &actor,
            action,
            key,
            &payload,
            fields,
            |mut tx| async move {
                let result = apply(&mut tx, actor_id, org_id, cmd).await;
                (tx, result)
            },
        )
        .await
    })
    .await
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn schedule_hashes_match_ts_call_sites() {
        let data: Value = serde_json::from_str(include_str!(
            "../../../kernel/tests/fixtures/command-vectors/payroll.json"
        ))
        .unwrap();
        for (op, count) in [
            ("payroll.schedule.create", 3),
            ("payroll.schedule.cancel", 1),
        ] {
            let cases = data["operations"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["operation"] == op)
                .unwrap()["cases"]
                .as_array()
                .unwrap();
            assert_eq!(cases.len(), count);
            for case in cases {
                let cmd = PayScheduleCommand::validated(&case["body"]).unwrap();
                assert_eq!(cmd.metadata().0, op);
                let value = cmd.hash_input();
                assert_eq!(command::stringify(&value), case["serialized"]);
                assert_eq!(command::digest(&value), case["sha256"]);
            }
        }
    }

    #[test]
    fn dates_clamp_to_the_target_month_end() {
        assert_eq!(base_date("2028-01", 1, Some(31)), "2028-02-29");
        assert_eq!(base_date("2026-02", 0, None), "2026-02-28");
        assert_eq!(base_date("2026-12", 1, Some(5)), "2027-01-05");
    }
}

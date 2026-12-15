//! 법인과 부서의 법인 배정. TS `packages/server/org-master/corporations.ts`와
//! `packages/contracts/corporations.ts` `corporationCommand`.

use ax_kernel::{
    ApiProblem,
    actor::Actor,
    command,
    db::{Tx, db_error},
    lock,
    time::{business_date, server_time},
    validate::{Fields, expect_object},
    write,
};
use serde::Serialize;
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use time::Date;
use utoipa::ToSchema;
use uuid::Uuid;

use super::{
    policy,
    service::{code, nullable_uuid, nullable_version, require_org_master},
};

const INVALID: &str = "법인 기준 입력값을 확인하세요.";

fn missing() -> ApiProblem {
    ApiProblem::not_found("법인 또는 부서를 찾을 수 없습니다.")
}

// `CorporationDirectory`(contracts/corporations.ts). OpenAPI 계약에 설명이 들어가지 않도록 스키마
// 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorporationDirectory {
    #[schema(format = Date)]
    today: String,
    #[schema(format = Date)]
    as_of: String,
    corporations: Vec<Corporation>,
    departments: Vec<CorporationDepartment>,
    history: Vec<CorporationHistory>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct Corporation {
    id: Uuid,
    code: String,
    name: String,
    business_number: Option<String>,
    row_version: i32,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorporationDepartment {
    id: Uuid,
    code: String,
    name: String,
    corporation_id: Option<Uuid>,
    latest_id: Option<Uuid>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct CorporationHistory {
    id: Uuid,
    org_id: Uuid,
    corporation_id: Uuid,
    #[schema(format = Date)]
    starts_on: String,
    reason: String,
    cancelled: bool,
}

/// `z.strictObject({ asOf: z.iso.date().optional(), orgId: z.uuid().optional() })
/// .safeParse(Object.fromEntries(searchParams))`. 같은 이름이 여러 번 오면 마지막 값을 쓴다.
pub(crate) fn parse_query(
    query: Option<&str>,
) -> Result<(Option<String>, Option<String>), ApiProblem> {
    let object: Map<String, Value> = form_urlencoded::parse(query.unwrap_or_default().as_bytes())
        .map(|(key, value)| (key.into_owned(), Value::from(value.into_owned())))
        .collect();
    let mut f = Fields::new(&object);
    let as_of = if object.contains_key("asOf") {
        f.iso_date("asOf").map(Some)
    } else {
        Some(None)
    };
    let org_id = f.optional_uuid("orgId");
    f.strict(&["asOf", "orgId"]);
    f.finish(|| Some((as_of?, org_id?)))
        .map_err(|_| ApiProblem::invalid("기준일과 부서를 확인하세요."))
}

/// `YYYY-MM-DD`(TS `businessDate`).
pub(crate) fn iso(date: Date) -> String {
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

/// DB 시각(`serverTime`)의 업무 기준 날짜.
pub(crate) async fn today(tx: &mut Tx) -> Result<(time::OffsetDateTime, String), ApiProblem> {
    let now = server_time(tx).await?;
    Ok((now, iso(business_date(now))))
}

/// TS `readCorporations`: 조회 조건 422(계정 확인 전), 읽기 전용 REPEATABLE READ 트랜잭션에서 계정
/// 재확인(잠금 없음), 전사 조직 기준 권한, 조회 순서다.
pub(super) async fn read(
    pool: &PgPool,
    session: &Actor,
    query: Option<&str>,
) -> Result<CorporationDirectory, ApiProblem> {
    let (as_of, org_id) = parse_query(query)?;
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, session, policy).await?;
    require_org_master(session, &current)?;
    let (_, today) = today(&mut tx).await?;
    let as_of = as_of.unwrap_or_else(|| today.clone());
    let corporations =
        sqlx::query_file_as!(Corporation, "src/org_master/sql/corporations/list.sql")
            .fetch_all(&mut *tx)
            .await
            .map_err(|error| db_error(&error))?;
    let departments = sqlx::query_file_as!(
        CorporationDepartment,
        "src/org_master/sql/corporations/departments.sql",
        as_of
    )
    .fetch_all(&mut *tx)
    .await
    .map_err(|error| db_error(&error))?;
    let history = match org_id {
        Some(raw) => sqlx::query_file_as!(
            CorporationHistory,
            "src/org_master/sql/corporations/history.sql",
            parse_id(&raw)?
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?,
        None => Vec::new(),
    };
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(CorporationDirectory {
        today,
        as_of,
        corporations,
        departments,
        history,
    })
}

// `corporationCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서(action이 먼저)와 같아 그대로 해시
// 입력이 된다(corporations.ts:91-98 `command(..., input, ...)`). UUID는 원문 문자열이다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(tag = "action", rename_all = "lowercase")]
pub(super) enum CorporationCommand {
    #[serde(rename_all = "camelCase")]
    Save {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        id: Option<String>,
        #[schema(minimum = 1)]
        row_version: Option<i64>,
        #[schema(pattern = r"^[A-Z0-9_-]{1,20}$")]
        code: String,
        #[schema(min_length = 1, max_length = 120)]
        name: String,
        #[schema(pattern = r"^\d{10}$")]
        business_number: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Assign {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(format = Uuid)]
        corporation_id: String,
        #[schema(format = Date)]
        starts_on: String,
        #[schema(min_length = 1, max_length = 200)]
        reason: String,
        #[schema(format = Uuid)]
        previous_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Cancel {
        #[schema(format = Uuid)]
        request_id: String,
        #[schema(format = Uuid)]
        org_id: String,
        #[schema(format = Uuid)]
        assignment_id: String,
    },
}

/// JS `/^\d{10}$/`(ASCII 숫자 열 자리).
fn is_business_number(text: &str) -> bool {
    text.len() == 10 && text.bytes().all(|byte| byte.is_ascii_digit())
}

impl CorporationCommand {
    /// `corporationCommand.safeParse`. 실패하면 Zod 세부 없이 422 "법인 기준 입력값을 확인하세요."다
    /// (corporations.ts:85-86, 권한 확인 전).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid(INVALID);
        let object = expect_object(body).map_err(|_| invalid())?;
        let mut f = Fields::new(object);
        let parsed = match object.get("action").and_then(Value::as_str) {
            Some("save") => {
                let request_id = f.uuid("requestId");
                let id = nullable_uuid(&mut f, "id", object.get("id"));
                let row_version = nullable_version(&mut f, "rowVersion", object.get("rowVersion"));
                let code = code(&mut f, "code");
                let name = f.trimmed("name", 1, 120);
                let business_number = match object.get("businessNumber") {
                    Some(Value::Null) => Some(None),
                    _ => f
                        .pattern("businessNumber", is_business_number, r"/^\d{10}$/")
                        .map(Some),
                };
                f.strict(&[
                    "action",
                    "requestId",
                    "id",
                    "rowVersion",
                    "code",
                    "name",
                    "businessNumber",
                ]);
                f.finish(|| {
                    Some(Self::Save {
                        request_id: request_id?,
                        id: id?,
                        row_version: row_version?,
                        code: code?,
                        name: name?,
                        business_number: business_number?,
                    })
                })
            }
            Some("assign") => {
                let request_id = f.uuid("requestId");
                let org_id = f.uuid("orgId");
                let corporation_id = f.uuid("corporationId");
                let starts_on = f.iso_date("startsOn");
                let reason = f.trimmed("reason", 1, 200);
                let previous_id = nullable_uuid(&mut f, "previousId", object.get("previousId"));
                f.strict(&[
                    "action",
                    "requestId",
                    "orgId",
                    "corporationId",
                    "startsOn",
                    "reason",
                    "previousId",
                ]);
                f.finish(|| {
                    Some(Self::Assign {
                        request_id: request_id?,
                        org_id: org_id?,
                        corporation_id: corporation_id?,
                        starts_on: starts_on?,
                        reason: reason?,
                        previous_id: previous_id?,
                    })
                })
            }
            Some("cancel") => {
                let request_id = f.uuid("requestId");
                let org_id = f.uuid("orgId");
                let assignment_id = f.uuid("assignmentId");
                f.strict(&["action", "requestId", "orgId", "assignmentId"]);
                f.finish(|| {
                    Some(Self::Cancel {
                        request_id: request_id?,
                        org_id: org_id?,
                        assignment_id: assignment_id?,
                    })
                })
            }
            _ => return Err(invalid()),
        };
        parsed.map_err(|_| invalid())
    }

    /// command_results operation과 감사 action(`"org.corporation." + action`).
    pub(super) fn operation(&self) -> &'static str {
        match self {
            Self::Save { .. } => "org.corporation.save",
            Self::Assign { .. } => "org.corporation.assign",
            Self::Cancel { .. } => "org.corporation.cancel",
        }
    }

    fn request_id(&self) -> &str {
        match self {
            Self::Save { request_id, .. }
            | Self::Assign { request_id, .. }
            | Self::Cancel { request_id, .. } => request_id,
        }
    }

    /// corporations.ts:196-200.
    fn changed_fields(&self) -> &'static [&'static str] {
        match self {
            Self::Save { .. } => &["code", "name", "businessNumber"],
            Self::Assign { .. } => &["orgId", "corporationId", "startsOn", "reason"],
            Self::Cancel { .. } => &["cancelledAt"],
        }
    }

    pub(super) fn hash_input(&self) -> Value {
        // 문자열, 정수, null만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// TS `changeCorporation`: `approvalWrite` 안에서 전사 조직 기준 권한, 멱등 `command()` 순서로 본다.
pub(super) async fn change(
    pool: &PgPool,
    session: &Actor,
    input: CorporationCommand,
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
                    let result = execute(&mut tx, current, input).await;
                    (tx, result)
                },
            )
            .await
        },
    )
    .await
}

fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

async fn execute(
    tx: &mut Tx,
    current: &Actor,
    input: &CorporationCommand,
) -> Result<Value, ApiProblem> {
    match input {
        CorporationCommand::Save {
            id,
            row_version,
            code,
            name,
            business_number,
            ..
        } => {
            save(
                tx,
                id.as_deref(),
                *row_version,
                code,
                name,
                business_number.as_deref(),
            )
            .await
        }
        CorporationCommand::Assign {
            org_id,
            corporation_id,
            starts_on,
            reason,
            previous_id,
            ..
        } => {
            let (org, _, today, latest) = locked_org(tx, org_id).await?;
            // TS는 `(latest?.id ?? null) !== input.previousId`로 DB 소문자 id와 원문을 문자열 비교한다.
            if latest.as_ref().map(|row| row.id.to_string()) != *previous_id {
                return Err(ApiProblem::conflict(
                    "부서 소속이 변경되었습니다. 다시 조회하세요.",
                    "CONFLICT",
                ));
            }
            if let Some(latest) = &latest {
                if *starts_on <= latest.starts_on || *starts_on < today {
                    return Err(ApiProblem::invalid(
                        "새 소속은 기존 이력 이후의 오늘 또는 미래 날짜에 배정하세요.",
                    ));
                }
                if latest.corporation_id.to_string() == *corporation_id {
                    return Err(ApiProblem::invalid("이전 배정과 다른 법인을 선택하세요."));
                }
            }
            let entity = sqlx::query_file_scalar!(
                "src/org_master/sql/corporations/exists.sql",
                parse_id(corporation_id)?
            )
            .fetch_optional(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?
            .ok_or_else(missing)?;
            let id = sqlx::query_file_scalar!(
                "src/org_master/sql/corporations/assign.sql",
                org,
                entity,
                starts_on,
                reason,
                current.actor_id
            )
            .fetch_one(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": id }))
        }
        CorporationCommand::Cancel {
            org_id,
            assignment_id,
            ..
        } => {
            let (_, now, today, latest) = locked_org(tx, org_id).await?;
            let Some(latest) =
                latest.filter(|row| row.id.to_string() == *assignment_id && row.starts_on > today)
            else {
                return Err(ApiProblem::conflict(
                    "마지막으로 예약한 미래 소속만 취소할 수 있습니다.",
                    "CONFLICT",
                ));
            };
            sqlx::query_file!(
                "src/org_master/sql/corporations/cancel.sql",
                latest.id,
                now,
                current.actor_id
            )
            .execute(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
            Ok(json!({ "id": latest.id }))
        }
    }
}

/// corporations.ts:101-140 법인 저장.
async fn save(
    tx: &mut Tx,
    id: Option<&str>,
    row_version: Option<i64>,
    code: &str,
    name: &str,
    business_number: Option<&str>,
) -> Result<Value, ApiProblem> {
    if id.is_none() != row_version.is_none() {
        return Err(ApiProblem::invalid("법인 변경 버전을 확인하세요."));
    }
    lock::xact_text(tx, "org.corporation.catalog").await?;
    let target = id.map(parse_id).transpose()?;
    let duplicate = sqlx::query_file_scalar!(
        "src/org_master/sql/corporations/duplicate.sql",
        target,
        code,
        business_number
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    if duplicate.is_some() {
        return Err(ApiProblem::conflict(
            "이미 등록된 법인 코드 또는 사업자등록번호입니다.",
            "CONFLICT",
        ));
    }
    let Some(target) = target else {
        let id = sqlx::query_file_scalar!(
            "src/org_master/sql/corporations/insert.sql",
            code,
            name,
            business_number
        )
        .fetch_one(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
        return Ok(json!({ "id": id }));
    };
    let current = sqlx::query_file!("src/org_master/sql/corporations/current.sql", target)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(missing)?;
    if current.code != code {
        return Err(ApiProblem::invalid(
            "등록한 법인 코드는 변경할 수 없습니다.",
        ));
    }
    if Some(i64::from(current.row_version)) != row_version {
        return Err(ApiProblem::conflict(
            "법인 정보가 변경되었습니다. 다시 조회하세요.",
            "CONFLICT",
        ));
    }
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = current
        .row_version
        .checked_add(1)
        .ok_or_else(ApiProblem::internal)?;
    let id = sqlx::query_file_scalar!(
        "src/org_master/sql/corporations/update.sql",
        target,
        code,
        name,
        business_number,
        next
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(json!({ "id": id }))
}

/// 취소하지 않은 마지막 배정(corporations.ts:150-155).
struct Latest {
    id: Uuid,
    corporation_id: Uuid,
    starts_on: String,
}

/// corporations.ts:141-155. 부서를 잠그고 DB 시각, 업무 기준 오늘, 마지막 배정을 읽는다.
async fn locked_org(
    tx: &mut Tx,
    org_id: &str,
) -> Result<(Uuid, time::OffsetDateTime, String, Option<Latest>), ApiProblem> {
    let org = sqlx::query_file_scalar!(
        "src/org_master/sql/corporations/org_lock.sql",
        parse_id(org_id)?
    )
    .fetch_optional(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?
    .ok_or_else(missing)?;
    let (now, today) = today(tx).await?;
    let latest = sqlx::query_file_as!(Latest, "src/org_master/sql/corporations/latest.sql", org)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    Ok((org, now, today, latest))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::{CorporationCommand, parse_query};

    /// `scripts/command-vectors.mjs org-master`가 TS 호출 지점(corporations.ts:91-98)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/org-master.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let mut seen = Vec::new();
        for op in fixture["operations"].as_array().unwrap() {
            let operation = op["operation"].as_str().unwrap();
            if !operation.starts_with("org.corporation.") {
                continue;
            }
            for case in op["cases"].as_array().unwrap() {
                let name = case["name"].as_str().unwrap();
                let input = CorporationCommand::parse(&case["body"]).unwrap();
                assert_eq!(input.operation(), operation, "{name}");
                let hashed = input.hash_input();
                assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
                assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
                seen.push(operation.to_owned());
            }
        }
        assert_eq!(seen.len(), 7);
    }

    #[test]
    fn parse_accepts_each_action_and_rejects_without_details() {
        let id = "11111111-1111-4111-8111-111111111111";
        let save = json!({
            "action": "save", "requestId": id, "id": null, "rowVersion": null,
            "code": " C1 ", "name": " 법인 ", "businessNumber": "0123456789"
        });
        let assign = json!({
            "action": "assign", "requestId": id, "orgId": id, "corporationId": id,
            "startsOn": "2026-12-15", "reason": " 사유 ", "previousId": null
        });
        let cancel =
            json!({ "action": "cancel", "requestId": id, "orgId": id, "assignmentId": id });
        assert_eq!(
            command::stringify(&CorporationCommand::parse(&save).unwrap().hash_input()),
            format!(
                r#"{{"action":"save","requestId":"{id}","id":null,"rowVersion":null,"code":"C1","name":"법인","businessNumber":"0123456789"}}"#
            )
        );
        assert!(CorporationCommand::parse(&assign).is_ok());
        assert!(CorporationCommand::parse(&cancel).is_ok());
        let with = |body: &Value, key: &str, value: Value| {
            let mut body = body.clone();
            body[key] = value;
            body
        };
        for bad in [
            Value::Null,
            json!({ "action": "drop" }),
            with(&save, "businessNumber", json!(" 0123456789")),
            with(&save, "businessNumber", json!("012345678")),
            with(&save, "rowVersion", json!(0)),
            with(&save, "code", json!("c1")),
            with(&assign, "startsOn", json!("2026-02-30")),
            with(&assign, "reason", json!("가".repeat(201))),
            with(&cancel, "memo", json!(1)),
        ] {
            let problem = CorporationCommand::parse(&bad).unwrap_err();
            assert_eq!(
                (
                    problem.status.as_u16(),
                    problem.message.as_str(),
                    problem.details.is_none()
                ),
                (422, super::INVALID, true),
                "{bad}"
            );
        }
    }

    #[test]
    fn query_uses_last_value_and_rejects_unknown_keys() {
        let id = "11111111-1111-4111-8111-111111111111";
        assert_eq!(
            parse_query(Some(&format!("asOf=bad&asOf=2026-12-15&orgId={id}"))).unwrap(),
            (Some("2026-12-15".to_owned()), Some(id.to_owned()))
        );
        assert_eq!(parse_query(None).unwrap(), (None, None));
        for bad in ["asOf=", "orgId=x", "page=1"] {
            let problem = parse_query(Some(bad)).unwrap_err();
            assert_eq!(problem.message, "기준일과 부서를 확인하세요.", "{bad}");
        }
    }
}

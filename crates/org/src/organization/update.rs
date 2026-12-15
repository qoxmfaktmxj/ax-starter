//! TS `packages/server/organization/service.ts:175-350` `updateOrganization`과
//! `apps/web/app/api/organization/route.ts`의 본문 검사(`organizationUpdate.safeParse`).
//!
//! 공통 `command()`가 아닌 인라인 멱등이다(모듈 계획 0.2절 인라인 표). 요청 계정과 대상 계정을
//! `app_users` FOR UPDATE로 잠그고 `command_results`를 직접 조회, 저장한다. 업무 오류(404, 409, 422)도
//! 상태와 `{code, message}`를 저장해 재전송에 그대로 돌려준다. TS는 advisory 잠금을 쓰지 않는다.

use ax_auth::{accounts, policy};
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    audit::{self, AuditEvent, AuditOutcome},
    command,
    db::{Tx, db_error},
    validate::{Fields, expect_object},
};
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

/// command_results operation(service.ts:38). 본문 오류 감사 action도 같다(route.ts:34).
pub const OPERATION: &str = "organization.update";
const NO_MANAGE: &str = "인사 기준정보 관리 권한이 없습니다";
const CHANGED: &str = "권한이 변경되었습니다";

// `organizationUpdate`(packages/contracts/organization.ts)의 `kind`. OpenAPI 계약에 설명이 들어가지 않도록
// 스키마 타입에는 문서 주석을 쓰지 않는다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
#[schema(as = OrganizationUpdateKind)]
pub enum UpdateKind {
    Account,
    Manager,
}

impl UpdateKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Account => "account",
            Self::Manager => "manager",
        }
    }

    /// 감사 action(service.ts:258-259).
    fn action(self) -> &'static str {
        match self {
            Self::Account => "organization.account",
            Self::Manager => "organization.manager",
        }
    }
}

// `organizationUpdate.safeParse(body).data`. UUID는 원문 문자열이다(TS는 대소문자를 바꾸지 않는다).
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrganizationUpdate)]
pub struct OrganizationUpdate {
    #[schema(format = Uuid)]
    request_id: String,
    kind: UpdateKind,
    #[schema(format = Uuid)]
    target_id: String,
    #[schema(format = Uuid)]
    employee_id: Option<String>,
    #[schema(minimum = 1)]
    row_version: i64,
}

// 성공 응답(service.ts:244).
#[derive(Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrganizationUpdateReply)]
pub(super) struct Reply {
    row_version: i32,
}

impl OrganizationUpdate {
    /// `organizationUpdate`(z.object(...).strict()). 실패하면 Zod 오류와 같은 422다.
    pub fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let object = expect_object(body)?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let kind = f
            .one_of("kind", &["account", "manager"])
            .map(|kind| match kind {
                "account" => UpdateKind::Account,
                _ => UpdateKind::Manager,
            });
        let target_id = f.uuid("targetId");
        // z.uuid().nullable(): null은 그대로, 나머지는 uuid 검사(키가 없으면 "received undefined").
        let employee_id = match object.get("employeeId") {
            Some(Value::Null) => Some(None),
            _ => f.uuid("employeeId").map(Some),
        };
        // z.number().int().positive(): 정수 검사(안전 정수 범위 포함) 뒤 >0을 따로 본다.
        let raw = object.get("rowVersion").and_then(Value::as_f64);
        let checked = f.int("rowVersion", f64::NEG_INFINITY, None);
        let row_version = if raw.is_some_and(|v| v.is_finite() && v.fract() == 0.0 && v <= 0.0) {
            f.fail("rowVersion", "Too small: expected number to be >0");
            None
        } else {
            checked
        };
        f.strict(&["requestId", "kind", "targetId", "employeeId", "rowVersion"]);
        f.finish(|| {
            Some(Self {
                request_id: request_id?,
                kind: kind?,
                target_id: target_id?,
                employee_id: employee_id?,
                row_version: row_version?,
            })
        })
    }

    /// 해시 입력 `[kind, targetId, employeeId, rowVersion]`(service.ts:255-256).
    pub fn hash_input(&self) -> Value {
        json!([
            self.kind.as_str(),
            self.target_id,
            self.employee_id,
            self.row_version
        ])
    }
}

/// `app_users` 잠금 행(service.ts:268-273).
struct Locked {
    id: Uuid,
    issuer: String,
    org_id: Option<Uuid>,
    active: i32,
    role_code: String,
    data_scope: String,
    authz_version: i32,
    row_version: i32,
}

/// service.ts:46-53 `isManager`. `actor`는 잠근 계정 행이다.
fn is_manager(session: &Actor, actor: &Locked) -> bool {
    policy::can(session, Permission::OrgManage)
        && session.data_scope == DataScope::All
        && actor.data_scope == "ALL"
        && policy::for_role(&actor.role_code)
            .permissions
            .contains(&Permission::OrgManage)
}

/// TS `updateOrganization`. 트랜잭션이 오류로 끝나면(403, 409 재사용, DB 오류) 별도 연결로 대상만 담은
/// 실패 감사(403은 DENIED, 나머지 FAILED)를 쓴다(service.ts:338-346). 저장한 업무 오류는 감사 없이
/// 그 상태와 문구로 돌려준다(service.ts:347-348).
pub async fn update(
    pool: &PgPool,
    session: &Actor,
    input: OrganizationUpdate,
) -> Result<Value, ApiProblem> {
    match transaction(pool, session, &input).await {
        Ok((StatusCode::OK, body)) => Ok(body),
        Ok((status, body)) => Err(stored_problem(status, &body)),
        Err(problem) => {
            let outcome = if problem.status == StatusCode::FORBIDDEN {
                AuditOutcome::Denied
            } else {
                AuditOutcome::Failed
            };
            let mut event = AuditEvent::new(session, input.kind.action(), outcome);
            event.subject_ids = vec![input.target_id.clone()];
            audit::write_failure(pool, event).await?;
            Err(problem)
        }
    }
}

/// 저장한 `{code, message}`를 같은 상태의 오류로 바꾼다.
fn stored_problem(status: StatusCode, body: &Value) -> ApiProblem {
    match (
        body.get("code").and_then(Value::as_str),
        body.get("message").and_then(Value::as_str),
    ) {
        (Some(code), Some(message)) => ApiProblem::new(status, code, message),
        _ => ApiProblem::internal(),
    }
}

async fn transaction(
    pool: &PgPool,
    session: &Actor,
    input: &OrganizationUpdate,
) -> Result<(StatusCode, Value), ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    match locked(&mut tx, session, input).await {
        Ok(outcome) => {
            tx.commit().await.map_err(|error| db_error(&error))?;
            Ok(outcome)
        }
        Err(problem) => {
            if let Err(error) = tx.rollback().await {
                tracing::error!(%error, "rollback failed");
            }
            Err(problem)
        }
    }
}

/// service.ts:262-336.
async fn locked(
    tx: &mut Tx,
    session: &Actor,
    input: &OrganizationUpdate,
) -> Result<(StatusCode, Value), ApiProblem> {
    let hash = command::digest(&input.hash_input());
    let target = Uuid::parse_str(&input.target_id).map_err(|_| ApiProblem::internal())?;
    let ids = match input.kind {
        UpdateKind::Account => vec![session.actor_id, target],
        UpdateKind::Manager => vec![session.actor_id],
    };
    let rows = sqlx::query_file_as!(
        Locked,
        "src/organization/sql/update/accounts_lock.sql",
        &ids
    )
    .fetch_all(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    let actor = rows
        .iter()
        .find(|row| row.id == session.actor_id)
        .filter(|row| row.active != 0 && is_manager(session, row))
        .ok_or_else(|| ApiProblem::forbidden(NO_MANAGE))?;
    if let Some(prior) = command::lookup(tx, actor.id, OPERATION, &input.request_id).await? {
        if prior.authz_version != actor.authz_version {
            return Err(ApiProblem::forbidden(CHANGED));
        }
        if prior.payload_hash != hash {
            return Err(ApiProblem::conflict(
                "같은 요청 ID에 다른 내용이 있습니다",
                "IDEMPOTENCY_KEY_REUSED",
            ));
        }
        let status = u16::try_from(prior.http_status)
            .ok()
            .and_then(|status| StatusCode::from_u16(status).ok())
            .ok_or_else(ApiProblem::internal)?;
        return Ok((status, prior.result));
    }
    if session.authz_version != actor.authz_version {
        return Err(ApiProblem::forbidden(CHANGED));
    }
    // TS `locked.find((item) => item.id === targetId)`: DB의 소문자 id와 원문 문자열 비교다.
    let account = rows
        .iter()
        .find(|row| row.id.to_string() == input.target_id);
    let (status, body) = match apply(tx, input, target, account).await {
        Ok(row_version) => (StatusCode::OK, json!({ "rowVersion": row_version })),
        // TS는 ApiError만 결과로 저장하고 DB 오류는 그대로 던진다(service.ts:308-312).
        Err(problem) if problem.status != StatusCode::INTERNAL_SERVER_ERROR => (
            problem.status,
            json!({ "code": problem.code, "message": problem.message }),
        ),
        Err(problem) => return Err(problem),
    };
    let self_updated = status == StatusCode::OK
        && input.kind == UpdateKind::Account
        && input.target_id == actor.id.to_string();
    let authz_version = actor
        .authz_version
        .checked_add(i32::from(self_updated))
        .ok_or_else(ApiProblem::internal)?;
    command::store(
        tx,
        actor.id,
        OPERATION,
        &input.request_id,
        &hash,
        authz_version,
        status.as_u16(),
        &body,
    )
    .await?;
    let succeeded = status == StatusCode::OK;
    let mut event = AuditEvent::new(
        session,
        input.kind.action(),
        if succeeded {
            AuditOutcome::Success
        } else {
            AuditOutcome::Failed
        },
    );
    event.subject_ids = std::iter::once(input.target_id.clone())
        .chain(input.employee_id.clone())
        .collect();
    if succeeded {
        event.changed_fields = vec![
            match input.kind {
                UpdateKind::Account => "employeeId",
                UpdateKind::Manager => "managerEmployeeId",
            }
            .to_owned(),
        ];
    }
    audit::write(tx, event).await?;
    Ok((status, body))
}

/// service.ts:175-245 `applyUpdate`. 바뀐 행 버전을 돌려준다.
async fn apply(
    tx: &mut Tx,
    input: &OrganizationUpdate,
    target: Uuid,
    account: Option<&Locked>,
) -> Result<i32, ApiProblem> {
    let current = match input.kind {
        UpdateKind::Manager => {
            sqlx::query_file_scalar!("src/organization/sql/update/organization_lock.sql", target)
                .fetch_optional(&mut **tx)
                .await
                .map_err(|error| db_error(&error))?
        }
        UpdateKind::Account => account.map(|row| row.row_version),
    }
    .ok_or_else(|| ApiProblem::not_found("변경 대상을 찾을 수 없습니다"))?;
    if i64::from(current) != input.row_version {
        return Err(ApiProblem::conflict(
            "다른 사용자가 변경했습니다. 새로 조회하세요",
            "VERSION_CONFLICT",
        ));
    }
    let employee = match &input.employee_id {
        Some(raw) => {
            let employee = Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())?;
            check_employee(tx, input, account, employee).await?;
            Some(employee)
        }
        None => None,
    };
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = current.checked_add(1).ok_or_else(ApiProblem::internal)?;
    match input.kind {
        UpdateKind::Manager => {
            sqlx::query_file!(
                "src/organization/sql/update/manager_set.sql",
                target,
                employee,
                next
            )
            .execute(&mut **tx)
            .await
            .map_err(|error| db_error(&error))?;
        }
        UpdateKind::Account => accounts::link_employee(tx, target, employee, current).await?,
    }
    Ok(next)
}

/// service.ts:198-228. 같은 조직의 재직 사원이고, 계정 연결이면 활성 계정이며 같은 issuer의 다른 계정에
/// 연결되지 않은 사원이어야 한다.
async fn check_employee(
    tx: &mut Tx,
    input: &OrganizationUpdate,
    account: Option<&Locked>,
    employee: Uuid,
) -> Result<(), ApiProblem> {
    if input.kind == UpdateKind::Account && !account.is_some_and(|row| row.active != 0) {
        return Err(ApiProblem::invalid(
            "비활성 계정에는 사원을 연결할 수 없습니다",
        ));
    }
    let found = sqlx::query_file!("src/organization/sql/update/employee_lock.sql", employee)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    // TS `employee.orgId !== orgId`: 조직장은 원문 targetId, 계정은 계정의 조직과 문자열로 비교한다.
    let same_org = found.as_ref().is_some_and(|row| {
        row.status == "ACTIVE"
            && match input.kind {
                UpdateKind::Manager => row.org_id.to_string() == input.target_id,
                UpdateKind::Account => account.and_then(|row| row.org_id) == Some(row.org_id),
            }
    });
    if !same_org {
        return Err(ApiProblem::invalid("같은 조직의 재직 사원을 선택하세요"));
    }
    if let Some(account) = account.filter(|_| input.kind == UpdateKind::Account) {
        let duplicate = sqlx::query_file_scalar!(
            "src/organization/sql/update/duplicate.sql",
            account.issuer,
            employee,
            account.id
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
        if duplicate.is_some() {
            return Err(ApiProblem::conflict(
                "같은 로그인 제공자의 다른 계정에 연결된 사원입니다",
                "ALREADY_LINKED",
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::OrganizationUpdate;

    /// `scripts/command-vectors.mjs organization`이 TS 호출 지점(route.ts:30, service.ts:254-257)에서
    /// 채집한 JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/organization.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let operations = fixture["operations"].as_array().unwrap();
        assert_eq!(operations.len(), 1);
        assert_eq!(operations[0]["operation"], super::OPERATION);
        let cases = operations[0]["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let hashed = OrganizationUpdate::parse(&case["body"])
                .unwrap()
                .hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
    }

    fn issues(body: &Value) -> Vec<(Value, String)> {
        let problem = OrganizationUpdate::parse(body).unwrap_err();
        assert!(problem.details.is_some());
        problem
            .issues
            .as_deref()
            .unwrap_or_default()
            .iter()
            .map(|issue| {
                (
                    issue["path"].clone(),
                    issue["message"].as_str().unwrap().to_owned(),
                )
            })
            .collect()
    }

    /// Node 24, Zod 4.6에서 `organizationUpdate.safeParse(body).error.issues`로 잰 경로와 메시지.
    #[test]
    fn errors_match_zod() {
        let id = "11111111-1111-4111-8111-111111111111";
        let valid = json!({
            "requestId": id, "kind": "account", "targetId": id, "employeeId": null, "rowVersion": 1
        });
        assert!(OrganizationUpdate::parse(&valid).is_ok());
        let with = |key: &str, value: Value| {
            let mut body = valid.clone();
            body[key] = value;
            body
        };
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().shift_remove("employeeId");
        let positive = "Too small: expected number to be >0".to_owned();
        let cases = vec![
            (
                Value::Null,
                vec![(
                    json!([]),
                    "Invalid input: expected object, received null".to_owned(),
                )],
            ),
            (
                missing,
                vec![(
                    json!(["employeeId"]),
                    "Invalid input: expected string, received undefined".to_owned(),
                )],
            ),
            (
                with("kind", json!("nope")),
                vec![(
                    json!(["kind"]),
                    r#"Invalid option: expected one of "account"|"manager""#.to_owned(),
                )],
            ),
            (
                with("rowVersion", json!(0)),
                vec![(json!(["rowVersion"]), positive.clone())],
            ),
            (
                with("rowVersion", json!(-1e20)),
                vec![
                    (
                        json!(["rowVersion"]),
                        "Too small: expected int to be >=-9007199254740991".to_owned(),
                    ),
                    (json!(["rowVersion"]), positive),
                ],
            ),
            (
                with("rowVersion", json!(1.5)),
                vec![(
                    json!(["rowVersion"]),
                    "Invalid input: expected int, received number".to_owned(),
                )],
            ),
            (
                with("memo", json!("x")),
                vec![(json!([]), r#"Unrecognized key: "memo""#.to_owned())],
            ),
        ];
        for (body, expected) in cases {
            assert_eq!(issues(&body), expected, "{body}");
        }
    }
}

//! 부서 계층. TS `packages/server/org-master/service.ts`와 `packages/contracts/org-master.ts`
//! `departmentCommand`.

use std::collections::{HashMap, HashSet};

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope, Permission},
    command,
    db::{Tx, db_error},
    lock,
    validate::{Fields, expect_object, js_trim},
    write,
};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::PgPool;
use utoipa::ToSchema;
use uuid::Uuid;

use super::policy;

/// 부서 저장 operation(service.ts:75). 실패 감사 action도 같다.
pub(super) const SAVE: &str = "org.master.save";
const INVALID: &str = "부서 코드, 이름, 상위 부서를 확인하세요.";

/// TS `requireOrgMaster(ctx, actor)`(service.ts:24-31). `actor`는 요청 시점 Actor, `current`는 트랜잭션
/// 안에서 다시 읽은 현재 계정이다. 둘 다 전사 범위가 아니면 403, 그다음 `org.master.manage` 권한을 본다.
pub fn require_org_master(actor: &Actor, current: &Actor) -> Result<(), ApiProblem> {
    if current.data_scope != DataScope::All || actor.data_scope != DataScope::All {
        return Err(ApiProblem::forbidden(
            "전사 조직 기준을 관리할 권한이 없습니다.",
        ));
    }
    write::require_grant(actor, current, Permission::OrgMasterManage)
}

// `Department`(contracts/org-master.ts). OpenAPI 계약에 설명이 들어가지 않도록 스키마 타입에는
// 문서 주석을 쓰지 않는다.
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrgMasterDepartment)]
pub(super) struct Department {
    id: Uuid,
    code: String,
    name: String,
    parent_id: Option<Uuid>,
    row_version: i32,
    direct_employee_count: i64,
}

/// TS `listDepartments`: 읽기 전용 트랜잭션에서 계정 재확인(잠금 없음), 전사 조직 기준 권한, 조회 순서다.
pub(super) async fn list(pool: &PgPool, session: &Actor) -> Result<Vec<Department>, ApiProblem> {
    let mut tx = ax_kernel::db::begin(pool)
        .await
        .map_err(|error| db_error(&error))?;
    sqlx::query("SET TRANSACTION READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    let current = write::approval_actor(&mut tx, session, policy).await?;
    require_org_master(session, &current)?;
    let rows = sqlx::query_file_as!(Department, "src/org_master/sql/departments/list.sql")
        .fetch_all(&mut *tx)
        .await
        .map_err(|error| db_error(&error))?;
    tx.commit().await.map_err(|error| db_error(&error))?;
    Ok(rows)
}

// `departmentCommand.parse` 결과. 직렬화 키 순서가 Zod shape 순서와 같아 그대로 해시 입력이 된다
// (service.ts:79-85 `command(..., parsed.data, ...)`). UUID는 원문 문자열이다(TS는 문자열로 비교한다).
#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
#[schema(as = OrgMasterDepartmentCommand)]
pub(super) struct DepartmentCommand {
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
    #[schema(format = Uuid)]
    parent_id: Option<String>,
}

/// JS `/^[A-Z0-9_-]{1,20}$/`. 법인 코드도 같은 식이다.
pub(super) fn is_code(text: &str) -> bool {
    (1..=20).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || b"_-".contains(&byte))
}

/// `z.uuid().nullable()`.
pub(crate) fn nullable_uuid(
    f: &mut Fields<'_>,
    key: &str,
    value: Option<&Value>,
) -> Option<Option<String>> {
    match value {
        Some(Value::Null) => Some(None),
        _ => f.uuid(key).map(Some),
    }
}

/// `z.number().int().positive().nullable()`. 메시지는 쓰지 않으므로 하한 1로 같은 판정을 한다.
pub(crate) fn nullable_version(
    f: &mut Fields<'_>,
    key: &str,
    value: Option<&Value>,
) -> Option<Option<i64>> {
    match value {
        Some(Value::Null) => Some(None),
        _ => f.int(key, 1.0, None).map(Some),
    }
}

/// `z.string().trim().regex(/^[A-Z0-9_-]{1,20}$/)`.
pub(crate) fn code(f: &mut Fields<'_>, key: &str) -> Option<String> {
    let value = js_trim(f.string(key)?);
    if is_code(value) {
        Some(value.to_owned())
    } else {
        f.fail(
            key,
            "Invalid string: must match pattern /^[A-Z0-9_-]{1,20}$/",
        );
        None
    }
}

impl DepartmentCommand {
    /// `departmentCommand.safeParse`. 실패하면 Zod 세부 없이 422 "부서 코드, 이름, 상위 부서를 확인하세요."다
    /// (service.ts:71-73, 권한 확인 전).
    pub(super) fn parse(body: &Value) -> Result<Self, ApiProblem> {
        let invalid = || ApiProblem::invalid(INVALID);
        let object = expect_object(body).map_err(|_| invalid())?;
        let mut f = Fields::new(object);
        let request_id = f.uuid("requestId");
        let id = nullable_uuid(&mut f, "id", object.get("id"));
        let row_version = nullable_version(&mut f, "rowVersion", object.get("rowVersion"));
        let code = code(&mut f, "code");
        let name = f.trimmed("name", 1, 120);
        let parent_id = nullable_uuid(&mut f, "parentId", object.get("parentId"));
        f.strict(&["requestId", "id", "rowVersion", "code", "name", "parentId"]);
        let parsed = f
            .finish(|| {
                Some(Self {
                    request_id: request_id?,
                    id: id?,
                    row_version: row_version?,
                    code: code?,
                    name: name?,
                    parent_id: parent_id?,
                })
            })
            .map_err(|_| invalid())?;
        // `.refine((value) => (value.id === null) === (value.rowVersion === null))`.
        if parsed.id.is_none() != parsed.row_version.is_none() {
            return Err(invalid());
        }
        Ok(parsed)
    }

    pub(super) fn hash_input(&self) -> Value {
        // 문자열, 정수, null만 있어 직렬화는 실패하지 않는다.
        serde_json::to_value(self).unwrap_or_default()
    }
}

/// TS `saveDepartment`: `approvalWrite`(actor 잠금, 재조회, 실패 감사) 안에서 전사 조직 기준 권한,
/// 멱등 `command()` 순서로 본다. 본문 검사는 호출 측이 쓰기 전에 끝냈다.
pub(super) async fn save(
    pool: &PgPool,
    session: &Actor,
    input: DepartmentCommand,
) -> Result<Value, ApiProblem> {
    let payload = input.hash_input();
    write::authorized_write(pool, session, policy, SAVE, &[], |tx, current| async move {
        if let Err(problem) = require_org_master(session, &current) {
            return (tx, Err(problem));
        }
        let (current, input) = (&current, &input);
        command::run(
            tx,
            current,
            SAVE,
            &input.request_id,
            &payload,
            &["code", "name", "parentId"],
            |mut tx| async move {
                let result = execute(&mut tx, input).await;
                (tx, result)
            },
        )
        .await
    })
    .await
}

fn parse_id(raw: &str) -> Result<Uuid, ApiProblem> {
    Uuid::parse_str(raw).map_err(|_| ApiProblem::internal())
}

fn duplicate() -> ApiProblem {
    ApiProblem::conflict("이미 등록된 부서 코드입니다.", "CONFLICT")
}

/// service.ts:88-178. 부서 사이의 비교는 TS처럼 원문 UUID 문자열과 DB의 소문자 문자열을 그대로 비교한다.
async fn execute(tx: &mut Tx, input: &DepartmentCommand) -> Result<Value, ApiProblem> {
    // 서로 다른 부서의 동시 이동도 한 계층에서 검증한다.
    lock::xact_text(tx, "org.master.hierarchy").await?;
    let target = match &input.id {
        Some(raw) => sqlx::query_file_scalar!(
            "src/org_master/sql/departments/target_lock.sql",
            parse_id(raw)?
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?,
        None => None,
    };
    if input.id.is_some() && target.is_none() {
        return Err(ApiProblem::not_found("변경할 부서를 찾을 수 없습니다."));
    }
    if let Some(version) = target
        && Some(i64::from(version)) != input.row_version
    {
        return Err(ApiProblem::conflict(
            "부서 정보가 변경되었습니다. 목록을 다시 조회하세요.",
            "VERSION_CONFLICT",
        ));
    }
    // 예약한 조직개편안이 바꾸거나 참조하는 부서는 직접 바꾸지 않는다.
    let reserved = sqlx::query_file_scalar!("src/org_master/sql/departments/reserved.sql")
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let mut touched = HashSet::new();
    for change in &reserved {
        if let Some(Value::String(org)) = change.get("orgId") {
            touched.insert(org.as_str());
        }
        if let Some(Value::String(parent)) = change.get("parentId")
            && !parent.is_empty()
        {
            touched.insert(parent.as_str());
        }
    }
    let reserved_id = |value: &Option<String>| {
        value
            .as_deref()
            .is_some_and(|value| touched.contains(value))
    };
    if reserved_id(&input.id) || reserved_id(&input.parent_id) {
        return Err(ApiProblem::conflict(
            "조직개편 예약에 포함된 부서는 개편안을 취소하거나 적용한 뒤 변경하세요.",
            "CONFLICT",
        ));
    }
    let hierarchy = sqlx::query_file!("src/org_master/sql/departments/hierarchy.sql")
        .fetch_all(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?;
    let rows: Vec<(String, &str, Option<String>, bool)> = hierarchy
        .iter()
        .map(|row| {
            (
                row.id.to_string(),
                row.code.as_str(),
                row.parent_id.map(|parent| parent.to_string()),
                row.closed,
            )
        })
        .collect();
    let id = input.id.as_deref();
    let parent_id = input.parent_id.as_deref();
    if rows.iter().any(|(row, _, _, closed)| {
        *closed && (Some(row.as_str()) == id || Some(row.as_str()) == parent_id)
    }) {
        return Err(ApiProblem::invalid(
            "폐지한 부서는 변경하거나 상위 부서로 지정할 수 없습니다.",
        ));
    }
    if rows
        .iter()
        .any(|(row, code, _, _)| *code == input.code && Some(row.as_str()) != id)
    {
        return Err(duplicate());
    }
    let parents: HashMap<&str, Option<&str>> = rows
        .iter()
        .map(|(row, _, parent, _)| (row.as_str(), parent.as_deref()))
        .collect();
    let mut visited: HashSet<&str> = id.into_iter().collect();
    let mut parent = parent_id;
    while let Some(current) = parent {
        if visited.contains(current) {
            return Err(ApiProblem::invalid(
                "자기 부서 또는 하위 부서를 상위 부서로 지정할 수 없습니다.",
            ));
        }
        let Some(next) = parents.get(current) else {
            return Err(ApiProblem::invalid("상위 부서를 찾을 수 없습니다."));
        };
        visited.insert(current);
        parent = *next;
    }
    let parent = parent_id.map(parse_id).transpose()?;
    let Some(version) = target else {
        let created = sqlx::query_file!(
            "src/org_master/sql/departments/insert.sql",
            input.code,
            input.name,
            parent
        )
        .fetch_optional(&mut **tx)
        .await
        .map_err(|error| db_error(&error))?
        .ok_or_else(duplicate)?;
        return Ok(json!({ "id": created.id, "rowVersion": created.row_version }));
    };
    // integer 열 한계를 넘으면 TS도 DB 오류(500)다.
    let next = version.checked_add(1).ok_or_else(ApiProblem::internal)?;
    let target = id
        .map(parse_id)
        .transpose()?
        .ok_or_else(ApiProblem::internal)?;
    let updated = sqlx::query_file!(
        "src/org_master/sql/departments/update.sql",
        target,
        input.code,
        input.name,
        parent,
        next
    )
    .fetch_one(&mut **tx)
    .await
    .map_err(|error| db_error(&error))?;
    Ok(json!({ "id": updated.id, "rowVersion": updated.row_version }))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]

    use std::fs;

    use ax_kernel::command;
    use serde_json::{Value, json};

    use super::DepartmentCommand;

    /// `scripts/command-vectors.mjs org-master`가 TS 호출 지점(service.ts:79-85)에서 채집한
    /// JSON.stringify 문자열과 sha256을 바이트 단위로 재현한다. `rejectedVariants`(id와 rowVersion 중
    /// 하나만 null)는 refine이 막는다.
    #[test]
    fn hash_input_matches_ts_vectors() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../kernel/tests/fixtures/command-vectors/org-master.json"
        );
        let fixture: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        let operation = fixture["operations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|op| op["operation"] == super::SAVE)
            .unwrap();
        let cases = operation["cases"].as_array().unwrap();
        assert_eq!(cases.len(), 2);
        for case in cases {
            let name = case["name"].as_str().unwrap();
            let input = DepartmentCommand::parse(&case["body"]).unwrap();
            let hashed = input.hash_input();
            assert_eq!(command::stringify(&hashed), case["serialized"], "{name}");
            assert_eq!(command::digest(&hashed), case["sha256"], "{name}");
        }
        assert_eq!(
            operation["rejectedVariants"],
            json!(["b0:null:id", "b0:null:rowVersion"])
        );
    }

    #[test]
    fn parse_trims_and_rejects_like_zod() {
        let id = "11111111-1111-4111-8111-111111111111";
        let body = json!({
            "requestId": id, "id": null, "rowVersion": null, "code": " AB_1-2 ", "name": " 부서 ", "parentId": null
        });
        let parsed = DepartmentCommand::parse(&body).unwrap();
        assert_eq!(
            command::stringify(&parsed.hash_input()),
            format!(
                r#"{{"requestId":"{id}","id":null,"rowVersion":null,"code":"AB_1-2","name":"부서","parentId":null}}"#
            )
        );
        let with = |key: &str, value: Value| {
            let mut body = body.clone();
            body[key] = value;
            body
        };
        for bad in [
            Value::Null,
            with("code", json!("ab")),
            with("code", json!("A".repeat(21))),
            with("name", json!("  ")),
            with("name", json!("가".repeat(121))),
            with("rowVersion", json!(1)),
            with("id", json!(id)),
            with("parentId", json!("x")),
            with("memo", json!(1)),
        ] {
            let problem = DepartmentCommand::parse(&bad).unwrap_err();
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
}

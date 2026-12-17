#![allow(clippy::unwrap_used, clippy::expect_used, clippy::disallowed_methods)]

//! 멱등 명령, 감사, 버전 검사. TS `packages/server/approvals/service.ts` `command()`(:112-171)와 같게 동작하는지 본다.
//! 해시 벡터는 `scripts/command-vectors.mjs`가 TS 호출 지점에서 채집한 값이다.

use std::{collections::BTreeSet, fs, path::Path};

use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
    audit::{self, AuditEvent, AuditOutcome},
    command, version,
};
use axum::http::StatusCode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

fn fixtures() -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures")
}

fn read_json(path: &Path) -> Value {
    serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap()
}

#[derive(Deserialize)]
struct JsonVector {
    input: String,
    serialized: String,
    sha256: String,
}

#[test]
fn stringify_matches_js_json_stringify() {
    let vectors: Vec<JsonVector> =
        serde_json::from_str(&fs::read_to_string(fixtures().join("json-vectors.json")).unwrap())
            .unwrap();
    assert_eq!(vectors.len(), 8);
    for v in vectors {
        let value: Value = serde_json::from_str(&v.input).unwrap();
        assert_eq!(command::stringify(&value), v.serialized, "{}", v.input);
        assert_eq!(command::digest(&value), v.sha256, "{}", v.input);
    }
}

#[test]
fn stringify_formats_numbers_like_js() {
    let cases = [
        (json!(1.0), "1"),
        (json!(-0.0), "0"),
        (json!(1e21), "1e+21"),
        (json!(1e20), "100000000000000000000"),
        (json!(1.5e-7), "1.5e-7"),
        (json!(0.000_001), "0.000001"),
        (json!(123.456), "123.456"),
        (json!(9_007_199_254_740_993_u64), "9007199254740992"),
        (json!(-5_i64), "-5"),
    ];
    for (value, expected) in cases {
        assert_eq!(command::stringify(&value), expected, "{value}");
    }
}

/// 모든 모듈의 TS 직렬화 문자열을 읽어 같은 바이트로 다시 쓰고 같은 sha256을 내는지 본다.
#[test]
fn captured_vectors_round_trip_byte_for_byte() {
    let dir = fixtures().join("command-vectors");
    let mut files = 0;
    let mut cases = 0;
    for entry in fs::read_dir(dir).unwrap() {
        let file = read_json(&entry.unwrap().path());
        files += 1;
        for op in file["operations"].as_array().unwrap() {
            for case in op["cases"].as_array().unwrap() {
                let serialized = case["serialized"].as_str().unwrap();
                let value: Value = serde_json::from_str(serialized).unwrap();
                let name = format!("{} {}", op["operation"], case["name"]);
                assert_eq!(command::stringify(&value), serialized, "{name}");
                assert_eq!(command::digest(&value), case["sha256"], "{name}");
                cases += 1;
            }
        }
    }
    assert_eq!(files, 27);
    assert!(cases > 300, "{cases}");
}

fn vector_cases(module: &str, operation: &str) -> Vec<Value> {
    let file = read_json(&fixtures().join(format!("command-vectors/{module}.json")));
    file["operations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|op| op["operation"] == operation)
        .unwrap()["cases"]
        .as_array()
        .unwrap()
        .clone()
}

// 모듈 DTO 방식: 필드를 Zod shape 순서로 선언하면 to_value가 그 순서를 지킨다(serde_json preserve_order).
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProjectCreate {
    org_id: String,
    request_id: String,
    action: String,
    title: String,
    owner_id: String,
    budget: String,
}

#[test]
fn dto_in_zod_shape_order_hashes_like_ts() {
    let case = &vector_cases("projects", "projects.project")[0];
    let mut dto: ProjectCreate = serde_json::from_value(case["body"].clone()).unwrap();
    dto.title = dto.title.trim().to_owned(); // Zod `.trim()`
    let value = serde_json::to_value(&dto).unwrap();
    assert_eq!(command::stringify(&value), case["serialized"]);
    assert_eq!(command::digest(&value), case["sha256"]);
}

// nullable은 null 키를 남기고(Option, skip 없음), optional 생략은 키를 지운다(skip_serializing_if).
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DraftLine {
    id: String,
    item_id: Option<String>,
    quantity: Option<i64>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PurchaseSave {
    request_id: String,
    lines: Vec<DraftLine>,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    row_version: Option<i64>,
}

#[test]
fn nullable_and_omitted_fields_hash_like_ts() {
    let cases = vector_cases("purchasing", "purchase.save");
    assert!(cases.iter().any(|c| c["name"] == "b0:null:lines[0].itemId"));
    assert!(cases.iter().any(|c| c["name"] == "b0:reverse:lines"));
    for case in cases {
        let dto: PurchaseSave = serde_json::from_value(case["body"].clone()).unwrap();
        let value = serde_json::to_value(&dto).unwrap();
        assert_eq!(
            command::stringify(&value),
            case["serialized"],
            "{}",
            case["name"]
        );
        assert_eq!(command::digest(&value), case["sha256"], "{}", case["name"]);
    }
}

#[test]
fn version_mismatch_is_409_version_conflict() {
    assert!(version::check(3, 3).is_ok());
    assert!(version::check(3, 3_i64).is_ok());
    assert!(version::check(3, (1_i64 << 32) + 3).is_err());
    let problem = version::check(4, 3).unwrap_err();
    assert_eq!(problem.status, StatusCode::CONFLICT);
    assert_eq!(problem.code, "VERSION_CONFLICT");
    assert_eq!(
        problem.message,
        "처리 상태가 바뀌었습니다. 다시 조회하세요."
    );
}

// ---------- DB ----------

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용하고 업무 계정 하나를 만든다.
async fn setup(pool: &PgPool) -> Actor {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal = read_json(&dir.join("meta/_journal.json"));
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    let actor_id: Uuid = sqlx::query_scalar(
        "INSERT INTO app_users (issuer, subject, role_code, data_scope, authz_version)
         VALUES ('kernel-test', 'command-actor', 'SALES_MANAGER', 'ALL', 3) RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    Actor {
        actor_id,
        user_id: "kernel-test-user".to_owned(),
        session_id: "kernel-test-session".to_owned(),
        role_code: "SALES_MANAGER".to_owned(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        permissions: BTreeSet::new(),
        authz_version: 3,
        correlation_id: Uuid::new_v4(),
    }
}

const OPERATION: &str = "projects.project";

// actor_id, correlation_id, action, outcome, subject_ids, changed_fields, source
type AuditRow = (Option<Uuid>, Uuid, String, String, Value, Value, String);

async fn things(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM kernel_things")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn make_things_table(pool: &PgPool) {
    sqlx::query("CREATE TABLE kernel_things (id uuid PRIMARY KEY, title text NOT NULL)")
        .execute(pool)
        .await
        .unwrap();
}

/// 업무 행 하나를 넣는 명령. TS `apply()`에 해당한다.
async fn create(
    pool: &PgPool,
    actor: &Actor,
    request_id: &str,
    payload: &Value,
) -> Result<Value, ApiProblem> {
    let tx = pool.begin().await.unwrap();
    let title = payload["title"].as_str().unwrap_or_default().to_owned();
    let (tx, result) = command::run(
        tx,
        actor,
        OPERATION,
        request_id,
        payload,
        &["title", "ownerId", "budget"],
        |mut tx| async move {
            let id = Uuid::new_v4();
            let inserted = sqlx::query("INSERT INTO kernel_things (id, title) VALUES ($1, $2)")
                .bind(id)
                .bind(title)
                .execute(&mut *tx)
                .await
                .map_err(|_| ApiProblem::internal());
            (tx, inserted.map(|_| json!({ "id": id })))
        },
    )
    .await;
    match &result {
        Ok(_) => tx.commit().await.unwrap(),
        Err(_) => tx.rollback().await.unwrap(),
    }
    result
}

#[sqlx::test]
async fn replay_returns_stored_result_once(pool: PgPool) {
    let actor = setup(&pool).await;
    make_things_table(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    let payload = json!({ "orgId": "o", "requestId": request_id, "title": "가상 과제" });
    let first = create(&pool, &actor, &request_id, &payload).await.unwrap();
    let second = create(&pool, &actor, &request_id, &payload).await.unwrap();
    assert_eq!(first, second);
    assert_eq!(things(&pool).await, 1);

    let row: (String, i32, i32, Value) = sqlx::query_as(
        "SELECT payload_hash, authz_version, http_status, result FROM command_results
         WHERE actor_id = $1 AND operation = $2 AND idempotency_key = $3",
    )
    .bind(actor.actor_id)
    .bind(OPERATION)
    .bind(&request_id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(row.0, command::digest(&payload));
    assert_eq!(row.1, 3);
    assert_eq!(row.2, 200);
    assert_eq!(row.3, first);

    let audits: Vec<AuditRow> = sqlx::query_as(
        "SELECT actor_id, correlation_id, action, outcome, subject_ids, changed_fields, source
         FROM audit_events",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(audits.len(), 1, "재전송은 감사를 다시 쓰지 않는다");
    let audit = &audits[0];
    assert_eq!(audit.0, Some(actor.actor_id));
    assert_eq!(audit.1, actor.correlation_id);
    assert_eq!(audit.2, OPERATION);
    assert_eq!(audit.3, "SUCCESS");
    assert_eq!(audit.4, json!([first["id"]]));
    assert_eq!(audit.5, json!(["title", "ownerId", "budget"]));
    assert_eq!(audit.6, "web");
}

#[sqlx::test]
async fn different_payload_with_same_request_id_is_409(pool: PgPool) {
    let actor = setup(&pool).await;
    make_things_table(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    create(&pool, &actor, &request_id, &json!({ "title": "가" }))
        .await
        .unwrap();
    let problem = create(&pool, &actor, &request_id, &json!({ "title": "나" }))
        .await
        .unwrap_err();
    assert_eq!(problem.status, StatusCode::CONFLICT);
    assert_eq!(problem.code, "IDEMPOTENCY_KEY_REUSED");
    assert_eq!(problem.message, "같은 요청 ID의 내용이 다릅니다.");
    assert_eq!(things(&pool).await, 1);
    // 다른 operation이나 다른 요청 ID는 별개 명령이다.
    create(
        &pool,
        &actor,
        &Uuid::new_v4().to_string(),
        &json!({ "title": "나" }),
    )
    .await
    .unwrap();
    assert_eq!(things(&pool).await, 2);
}

#[sqlx::test]
async fn stored_result_from_older_authz_version_is_403(pool: PgPool) {
    let mut actor = setup(&pool).await;
    make_things_table(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    let payload = json!({ "title": "가" });
    create(&pool, &actor, &request_id, &payload).await.unwrap();
    actor.authz_version = 4;
    let problem = create(&pool, &actor, &request_id, &payload)
        .await
        .unwrap_err();
    assert_eq!(problem.status, StatusCode::FORBIDDEN);
    assert_eq!(problem.code, "FORBIDDEN");
    assert_eq!(problem.message, "권한이 변경되었습니다.");
}

#[sqlx::test]
async fn row_version_conflict_inside_command_stores_nothing(pool: PgPool) {
    let actor = setup(&pool).await;
    let request_id = Uuid::new_v4().to_string();
    let payload = json!({ "rowVersion": 3 });
    let tx = pool.begin().await.unwrap();
    let (tx, result) = command::run(
        tx,
        &actor,
        OPERATION,
        &request_id,
        &payload,
        &["status"],
        |tx| async move { (tx, version::check(4, 3).map(|()| json!({ "id": "x" }))) },
    )
    .await;
    let problem = result.unwrap_err();
    tx.rollback().await.unwrap();
    assert_eq!(problem.status, StatusCode::CONFLICT);
    assert_eq!(problem.code, "VERSION_CONFLICT");
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM command_results")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}

#[sqlx::test]
async fn failure_audit_survives_rollback(pool: PgPool) {
    let actor = setup(&pool).await;
    make_things_table(&pool).await;
    let tx = pool.begin().await.unwrap();
    let actor_ref = &actor;
    let (tx, outcome) = command::run(
        tx,
        &actor,
        OPERATION,
        &Uuid::new_v4().to_string(),
        &json!({}),
        &["title"],
        |mut tx| async move {
            // 여러 단계에 `?`를 쓰려면 tx를 빌리는 안쪽 async 블록을 먼저 끝내고 tx를 돌려준다.
            let outcome = async {
                sqlx::query("INSERT INTO kernel_things (id, title) VALUES ($1, '롤백될 행')")
                    .bind(Uuid::new_v4())
                    .execute(&mut *tx)
                    .await
                    .map_err(|_| ApiProblem::internal())?;
                audit::write(
                    &mut tx,
                    AuditEvent::new(actor_ref, "inside.tx", AuditOutcome::Success),
                )
                .await?;
                Err::<Value, _>(ApiProblem::not_found(
                    "프로젝트, 작업 또는 사원을 찾을 수 없습니다.",
                ))
            }
            .await;
            (tx, outcome)
        },
    )
    .await;
    assert!(outcome.is_err());
    tx.rollback().await.unwrap();
    audit::write_failure(
        &pool,
        AuditEvent::new(&actor, OPERATION, AuditOutcome::Denied),
    )
    .await
    .unwrap();

    assert_eq!(things(&pool).await, 0);
    let audits: Vec<(String, String, Value, Value)> =
        sqlx::query_as("SELECT action, outcome, subject_ids, changed_fields FROM audit_events")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        audits,
        [(
            OPERATION.to_owned(),
            "DENIED".to_owned(),
            json!([]),
            json!([])
        )]
    );
    let stored: i64 = sqlx::query_scalar("SELECT count(*) FROM command_results")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, 0);
}

#[sqlx::test]
async fn audit_outcomes_use_ts_strings(pool: PgPool) {
    let actor = setup(&pool).await;
    for outcome in [
        AuditOutcome::Success,
        AuditOutcome::Denied,
        AuditOutcome::Failed,
        AuditOutcome::Started,
        AuditOutcome::Unknown,
    ] {
        audit::write_failure(&pool, AuditEvent::new(&actor, "x", outcome))
            .await
            .unwrap();
    }
    let outcomes: Vec<String> =
        sqlx::query_scalar("SELECT outcome FROM audit_events ORDER BY outcome")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(
        outcomes,
        ["DENIED", "FAILED", "STARTED", "SUCCESS", "UNKNOWN"]
    );
}

// ---------- 요청 ID 원문 키 ----------

/// TS가 처리해 저장한 대문자 요청 ID를 Rust가 같은 원문으로 받으면 저장 결과를 돌려준다.
/// 소문자로 바꾼 키는 TS처럼 다른 명령이다(대소문자를 바꾸지 않는다).
#[sqlx::test]
async fn uppercase_key_stored_by_ts_replays_byte_for_byte(pool: PgPool) {
    let actor = setup(&pool).await;
    make_things_table(&pool).await;
    let key = "A0B1C2D3-0000-4000-8000-00000000ABCD";
    let payload = json!({ "requestId": key, "title": "가" });
    // TS command()가 저장한 행과 같은 값(키는 원문, 해시는 sha256(JSON.stringify)).
    let stored = json!({ "id": "c0000000-0000-4000-8000-0000000000aa" });
    sqlx::query(
        "INSERT INTO command_results
           (actor_id, operation, idempotency_key, payload_hash, authz_version, http_status, result)
         VALUES ($1, $2, $3, $4, 3, 200, $5)",
    )
    .bind(actor.actor_id)
    .bind(OPERATION)
    .bind(key)
    .bind(command::digest(&payload))
    .bind(&stored)
    .execute(&pool)
    .await
    .unwrap();

    assert_eq!(create(&pool, &actor, key, &payload).await.unwrap(), stored);
    assert_eq!(
        things(&pool).await,
        0,
        "저장 결과를 돌려주고 다시 실행하지 않는다"
    );

    let lower = key.to_lowercase();
    let lower_payload = json!({ "requestId": lower, "title": "가" });
    create(&pool, &actor, &lower, &lower_payload).await.unwrap();
    assert_eq!(things(&pool).await, 1);
    let mut keys: Vec<String> =
        sqlx::query_scalar("SELECT idempotency_key FROM command_results WHERE actor_id = $1")
            .bind(actor.actor_id)
            .fetch_all(&pool)
            .await
            .unwrap();
    keys.sort();
    assert_eq!(keys, [key.to_owned(), lower]);
}

/// Zod 4 `z.uuid()`(regexes.js `uuid()`)와 같은 판정. 대소문자를 그대로 받고 다른 표기는 거부한다.
#[test]
fn request_id_format_matches_zod_uuid() {
    let cases = [
        ("a0000000-0000-4000-8000-000000000001", true),
        ("A0000000-0000-4000-8000-000000000001", true),
        ("a0000000-0000-8000-b000-0000000000ff", true),
        ("00000000-0000-0000-0000-000000000000", true),
        ("ffffffff-ffff-ffff-ffff-ffffffffffff", true),
        ("FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", false),
        ("a0000000-0000-0000-8000-000000000001", false),
        ("a0000000-0000-9000-8000-000000000001", false),
        ("a0000000-0000-4000-c000-000000000001", false),
        ("{a0000000-0000-4000-8000-000000000001}", false),
        (" a0000000-0000-4000-8000-000000000001", false),
        ("a0000000-0000-4000-8000-000000000001\n", false),
        ("a0000000000040008000000000000001", false),
        ("urn:uuid:a0000000-0000-4000-8000-000000000001", false),
        ("g0000000-0000-4000-8000-000000000001", false),
        ("", false),
    ];
    for (value, expected) in cases {
        assert_eq!(ax_kernel::validate::is_uuid(value), expected, "{value:?}");
    }
}

// 모듈 DTO 관례(snake_case 필드 + serde camelCase). 오류 경로는 Valid가 "requestId"로 바꾼다.
#[derive(Deserialize, garde::Validate)]
#[serde(rename_all = "camelCase")]
struct WithRequestId {
    #[garde(custom(ax_kernel::validate::uuid))]
    request_id: String,
}

/// 형식 오류는 Zod `.parse` 실패와 같은 422 VALIDATION, issues `[{path:["requestId"], message:"Invalid UUID"}]`.
#[tokio::test]
async fn invalid_request_id_is_zod_422() {
    use axum::{
        Router,
        body::{Body, to_bytes},
        http::{Request, header},
        routing::post,
    };
    use tower::ServiceExt;

    let app = Router::new().route(
        "/cmd",
        post(
            |ax_kernel::validate::Valid(input): ax_kernel::validate::Valid<WithRequestId>| async move {
                input.request_id
            },
        ),
    );
    for (key, status) in [
        ("A0000000-0000-4000-8000-000000000001", StatusCode::OK),
        (
            "{a0000000-0000-4000-8000-000000000001}",
            StatusCode::UNPROCESSABLE_ENTITY,
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::post("/cmd")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(json!({ "requestId": key }).to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), status, "{key}");
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        if status == StatusCode::OK {
            assert_eq!(bytes, key.as_bytes(), "원문 그대로 넘긴다");
            continue;
        }
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["code"], "VALIDATION");
        assert_eq!(body["message"], "입력값을 확인하세요");
        assert_eq!(
            body["details"],
            json!({ "formErrors": [], "fieldErrors": { "requestId": ["Invalid UUID"] } })
        );
        assert_eq!(
            body["issues"],
            json!([{ "path": ["requestId"], "message": "Invalid UUID" }])
        );
    }
}

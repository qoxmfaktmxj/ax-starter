#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_org::reorganization::apply_due`. TS `tests/integration/reorganization.test.ts:260-332`가
//! `applyDueReorganizations`를 직접 부르는 부분을 옮겼다(HTTP로 부를 수 없다). 개편안 저장, 확정, 조회는 같은
//! 서비스 함수를 쓰고 기대값은 TS 시험과 같다. 적용 검증 실패(FAILED)와 효력일 전 예약은 TS `applyOne`의 규칙이다.

use std::{fs, path::Path};

use ax_auth::policy;
use ax_kernel::actor::{Actor, DataScope};
use ax_org::reorganization::{ReorganizationCommand, apply_due, change, chart, directory};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

const ADMIN: &str = "d0000000-0000-4000-8000-000000000001";
const ROOT: &str = "a0000000-0000-4000-8000-000000000001";
const ALPHA: &str = "a0000000-0000-4000-8000-000000000002";
const BETA: &str = "a0000000-0000-4000-8000-000000000003";
const CHILD: &str = "a0000000-0000-4000-8000-000000000004";
const CREATED: &str = "a0000000-0000-4000-8000-000000000005";
const PEOPLE: [&str; 3] = [
    "e0000000-0000-4000-8000-000000000001",
    "e0000000-0000-4000-8000-000000000002",
    "e0000000-0000-4000-8000-000000000003",
];
const REASON: &str = "b0000000-0000-4000-8000-000000000001";

async fn setup(pool: &PgPool) {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../db/migrations");
    let journal: Value =
        serde_json::from_str(&fs::read_to_string(dir.join("meta/_journal.json")).unwrap()).unwrap();
    for entry in journal["entries"].as_array().unwrap() {
        let file = format!("{}.sql", entry["tag"].as_str().unwrap());
        sqlx::raw_sql(&fs::read_to_string(dir.join(file)).unwrap())
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::raw_sql(&format!(
        r#"INSERT INTO organizations (id, code, name, parent_id) VALUES
             ('{ROOT}', 'R', '가상 본부', NULL),
             ('{ALPHA}', 'A', '가상 알파팀', '{ROOT}'),
             ('{BETA}', 'B', '가상 베타팀', '{ROOT}'),
             ('{CHILD}', 'C', '가상 하위팀', '{ALPHA}');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date) VALUES
             ('{}', 'RG0', '개편 가상사원0', '{ALPHA}', '2020-01-01'),
             ('{}', 'RG1', '개편 가상사원1', '{ALPHA}', '2020-01-01'),
             ('{}', 'RG2', '개편 가상사원2', '{CHILD}', '2020-01-01');
           INSERT INTO hr_basis (id, kind, code, name) VALUES ('{REASON}', 'REASON', 'RG', '조직개편');
           INSERT INTO app_users (id, issuer, subject, org_id, role_code, data_scope)
           VALUES ('{ADMIN}', 'local-password', 'admin', '{ROOT}', 'HR_ADMIN', 'ALL');"#,
        PEOPLE[0], PEOPLE[1], PEOPLE[2]
    ))
    .execute(pool)
    .await
    .unwrap();
}

fn admin() -> Actor {
    Actor {
        actor_id: ADMIN.parse().unwrap(),
        user_id: "user".to_owned(),
        session_id: "session".to_owned(),
        permissions: policy::for_role("HR_ADMIN").permissions,
        role_code: "HR_ADMIN".to_owned(),
        data_scope: DataScope::All,
        org_id: None,
        employee_id: None,
        authz_version: 1,
        correlation_id: Uuid::new_v4(),
    }
}

async fn send(pool: &PgPool, body: Value) -> Result<Value, (u16, String)> {
    let input = ReorganizationCommand::parse(&body).unwrap();
    change(pool, &admin(), input)
        .await
        .map_err(|problem| (problem.status.as_u16(), problem.message))
}

async fn save(pool: &PgPool, changes: Value) -> (String, i64) {
    let saved = send(
        pool,
        json!({
            "action": "save", "requestId": Uuid::new_v4().to_string(), "id": null, "rowVersion": null,
            "title": "가상 조직개편", "effectiveOn": "2099-01-01", "reasonId": REASON, "changes": changes
        }),
    )
    .await
    .unwrap();
    (
        saved["id"].as_str().unwrap().to_owned(),
        saved["rowVersion"].as_i64().unwrap(),
    )
}

async fn command(
    pool: &PgPool,
    action: &str,
    id: &str,
    row_version: i64,
) -> Result<Value, (u16, String)> {
    send(
        pool,
        json!({ "action": action, "requestId": Uuid::new_v4().to_string(), "id": id, "rowVersion": row_version }),
    )
    .await
}

/// 확정한 개편안의 효력일을 업무 시간대 오늘로 옮긴다(TS 시험 :272-276).
async fn make_due(pool: &PgPool, id: &str) -> String {
    sqlx::query_scalar(
        "UPDATE hr_reorganizations SET effective_on = (clock_timestamp() AT TIME ZONE 'Asia/Seoul')::date
         WHERE id = $1::uuid RETURNING effective_on::text",
    )
    .bind(id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn plan(pool: &PgPool, id: &str) -> Value {
    let found = directory(pool, &admin(), Some(&format!("id={id}")))
        .await
        .unwrap();
    serde_json::to_value(found).unwrap()["selected"].clone()
}

async fn departments(pool: &PgPool, as_of: &str) -> Vec<Value> {
    let found = chart(pool, &admin(), Some(&format!("asOf={as_of}")))
        .await
        .unwrap();
    let found = serde_json::to_value(found).unwrap();
    assert_eq!(found["asOf"], as_of);
    found["departments"].as_array().unwrap().clone()
}

fn node<'a>(nodes: &'a [Value], id: &str) -> Option<&'a Value> {
    nodes.iter().find(|n| n["id"] == id)
}

fn previous_day(day: &str) -> String {
    let parts: Vec<i32> = day.split('-').map(|p| p.parse().unwrap()).collect();
    let date = time::Date::from_calendar_date(
        parts[0],
        time::Month::try_from(u8::try_from(parts[1]).unwrap()).unwrap(),
        u8::try_from(parts[2]).unwrap(),
    )
    .unwrap()
    .previous_day()
    .unwrap();
    format!(
        "{:04}-{:02}-{:02}",
        date.year(),
        u8::from(date.month()),
        date.day()
    )
}

fn full_plan() -> Value {
    json!([
        { "kind": "CREATE", "orgId": CREATED, "code": "N", "name": "가상 신설팀", "parentId": BETA },
        { "kind": "RENAME", "orgId": BETA, "name": "가상 베타본부" },
        { "kind": "MOVE", "orgId": CHILD, "parentId": CREATED },
        { "kind": "ASSIGN", "employeeId": PEOPLE[0], "orgId": CREATED },
        { "kind": "ASSIGN", "employeeId": PEOPLE[1], "orgId": BETA },
        { "kind": "CLOSE", "orgId": ALPHA }
    ])
}

// TS 시험 :260-332. 효력일이 된 예약은 취소하지 못하고, 적용하면 부서와 사원 원장, 발령 이력이 바뀌며
// 과거 기준일 조직도는 발령 이력과 저장한 부서 변경 전 값으로 되돌려 계산한다.
#[sqlx::test]
async fn applies_a_due_plan_to_the_ledgers_and_keeps_past_charts(pool: PgPool) {
    setup(&pool).await;
    let (id, version) = save(&pool, full_plan()).await;
    let reserved = command(&pool, "confirm", &id, version).await.unwrap();
    let reserved_version = reserved["rowVersion"].as_i64().unwrap();
    let day = make_due(&pool, &id).await;
    assert_eq!(
        command(&pool, "cancel", &id, reserved_version)
            .await
            .unwrap_err(),
        (409, "효력일이 된 개편안은 취소할 수 없습니다.".to_owned())
    );

    assert_eq!(apply_due(&pool).await.unwrap(), 1);
    let applied = plan(&pool, &id).await;
    assert_eq!(applied["status"], "APPLIED");
    assert_eq!(applied["rowVersion"], reserved_version + 1);
    assert_eq!(applied["issues"], json!([]));
    // 다시 불러도 적용한 개편안은 건너뛴다.
    assert_eq!(apply_due(&pool).await.unwrap(), 0);

    let closed: Option<String> =
        sqlx::query_scalar("SELECT closed_on::text FROM organizations WHERE id = $1::uuid")
            .bind(ALPHA)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(closed.as_deref(), Some(day.as_str()));
    let created: (String, String, Option<Uuid>) =
        sqlx::query_as("SELECT code, name, parent_id FROM organizations WHERE id = $1::uuid")
            .bind(CREATED)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        created,
        (
            "N".to_owned(),
            "가상 신설팀".to_owned(),
            Some(BETA.parse().unwrap())
        )
    );
    let mut moved: Vec<(String, String, i32)> = sqlx::query_as(
        "SELECT id::text, org_id::text, row_version FROM employees ORDER BY employee_no",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    moved.sort();
    assert_eq!(
        moved,
        [
            (PEOPLE[0].to_owned(), CREATED.to_owned(), 2),
            (PEOPLE[1].to_owned(), BETA.to_owned(), 2),
            (PEOPLE[2].to_owned(), CHILD.to_owned(), 1),
        ]
    );
    let appointments: Vec<(String, String, Uuid, String, Value, Value, Uuid)> = sqlx::query_as(
        "SELECT employee_id::text, effective_date::text, reason_id, reason, before_assignment,
                after_assignment, actor_id
         FROM hr_appointments ORDER BY employee_id",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(appointments.len(), 2);
    assert_eq!(
        appointments[0],
        (
            PEOPLE[0].to_owned(),
            day.clone(),
            REASON.parse().unwrap(),
            "조직개편".to_owned(),
            json!({ "orgId": ALPHA, "orgName": "가상 알파팀", "grade": "", "position": "" }),
            json!({ "orgId": CREATED, "orgName": "가상 신설팀", "grade": "", "position": "" }),
            ADMIN.parse().unwrap(),
        )
    );
    assert_eq!(appointments[1].5["orgName"], "가상 베타본부");
    let snapshots: Vec<(String, Option<Value>)> = sqlx::query_as(
        "SELECT change ->> 'kind', before_unit FROM hr_reorganization_changes ORDER BY seq",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        snapshots,
        [
            ("CREATE".to_owned(), None),
            (
                "RENAME".to_owned(),
                Some(
                    json!({ "name": "가상 베타팀", "parentId": ROOT, "closedOn": null, "managerId": null })
                )
            ),
            (
                "MOVE".to_owned(),
                Some(
                    json!({ "name": "가상 하위팀", "parentId": ALPHA, "closedOn": null, "managerId": null })
                )
            ),
            ("ASSIGN".to_owned(), None),
            ("ASSIGN".to_owned(), None),
            (
                "CLOSE".to_owned(),
                Some(
                    json!({ "name": "가상 알파팀", "parentId": ROOT, "closedOn": null, "managerId": null })
                )
            ),
        ]
    );

    let past = departments(&pool, &previous_day(&day)).await;
    let alpha = node(&past, ALPHA).unwrap();
    assert_eq!(
        (alpha["directCount"].clone(), alpha["totalCount"].clone()),
        (json!(2), json!(3))
    );
    assert_eq!(node(&past, BETA).unwrap()["name"], "가상 베타팀");
    assert!(node(&past, CREATED).is_none());
    assert_eq!(node(&past, CHILD).unwrap()["parentId"], ALPHA);
    let current = departments(&pool, &day).await;
    assert!(node(&current, ALPHA).is_none());
    let created = node(&current, CREATED).unwrap();
    assert_eq!(
        (
            created["directCount"].clone(),
            created["totalCount"].clone()
        ),
        (json!(1), json!(2))
    );

    let audits: Vec<(String, String, Option<Uuid>, String, Value)> = sqlx::query_as(
        "SELECT action, outcome, actor_id, source, changed_fields FROM audit_events
         WHERE subject_ids ? $1 ORDER BY action",
    )
    .bind(&id)
    .fetch_all(&pool)
    .await
    .unwrap();
    let admin_id: Uuid = ADMIN.parse().unwrap();
    assert_eq!(
        audits
            .iter()
            .filter(|a| a.1 == "SUCCESS")
            .map(|a| a.0.as_str())
            .collect::<Vec<_>>(),
        [
            "org.reorganization.apply",
            "org.reorganization.confirm",
            "org.reorganization.save"
        ]
    );
    assert_eq!(
        audits[0],
        (
            "org.reorganization.apply".to_owned(),
            "SUCCESS".to_owned(),
            Some(admin_id),
            "worker".to_owned(),
            json!(["status"])
        )
    );
}

// TS `applyOne`(reorganization.ts:598-628): 효력일 뒤 발령이 먼저 적용된 사원이 있으면 원장을 바꾸지 않고
// FAILED와 실패 사유를 남긴다. 효력일 전 예약은 그대로 둔다.
#[sqlx::test]
async fn marks_a_due_plan_failed_when_a_later_appointment_exists(pool: PgPool) {
    setup(&pool).await;
    let (later, later_version) = save(
        &pool,
        json!([{ "kind": "RENAME", "orgId": ROOT, "name": "가상 본사" }]),
    )
    .await;
    command(&pool, "confirm", &later, later_version)
        .await
        .unwrap();
    let (id, version) = save(
        &pool,
        json!([{ "kind": "ASSIGN", "employeeId": PEOPLE[2], "orgId": BETA }]),
    )
    .await;
    let reserved = command(&pool, "confirm", &id, version).await.unwrap();
    let day = make_due(&pool, &id).await;
    sqlx::query(
        "INSERT INTO hr_appointments (employee_id, effective_date, reason_id, reason, before_assignment,
             after_assignment, actor_id)
         VALUES ($1::uuid, '2099-12-31', $2::uuid, '조직개편', $3, $3, $4::uuid)",
    )
    .bind(PEOPLE[2])
    .bind(REASON)
    .bind(json!({ "orgId": CHILD, "orgName": "가상 하위팀", "grade": "G1", "position": "" }))
    .bind(ADMIN)
    .execute(&pool)
    .await
    .unwrap();

    assert_eq!(apply_due(&pool).await.unwrap(), 0);
    let failed = plan(&pool, &id).await;
    assert_eq!(failed["status"], "FAILED");
    assert_eq!(
        failed["failure"],
        "효력일 이후 발령이 먼저 적용된 사원이 있습니다: RG2 개편 가상사원2"
    );
    assert_eq!(
        failed["rowVersion"],
        reserved["rowVersion"].as_i64().unwrap() + 1
    );
    assert_eq!(plan(&pool, &later).await["status"], "CONFIRMED");
    let org: String = sqlx::query_scalar("SELECT org_id::text FROM employees WHERE id = $1::uuid")
        .bind(PEOPLE[2])
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(org, CHILD);
    let outcome: (String, Option<Uuid>, String) = sqlx::query_as(
        "SELECT outcome, actor_id, source FROM audit_events
         WHERE action = 'org.reorganization.apply' AND subject_ids ? $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        outcome,
        (
            "FAILED".to_owned(),
            Some(ADMIN.parse().unwrap()),
            "worker".to_owned()
        )
    );
    // 실패한 개편안은 효력일 전날 조직에 다시 적용해 보여 준다.
    assert_eq!(failed["effectiveOn"], day);
    assert_eq!(failed["issues"], json!([]));
}

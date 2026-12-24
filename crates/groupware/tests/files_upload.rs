#![allow(clippy::unwrap_used, clippy::expect_used)]

//! 업로드 취소 안전성. 요청이 끊겨 핸들러가 버려져도 저장된 객체는 언제나 첨부 행이 있다(고아 객체 없음).
//! TS(Node)는 클라이언트가 끊겨도 insert를 끝까지 하고, insert가 실패하면 객체를 지운다
//! (`packages/server/files/service.ts:51-87`).

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use ax_auth::cookie;
use ax_kernel::{Config, time::DbTime};
use axum::{
    Router,
    body::Body,
    extract::FromRef,
    http::{Request, StatusCode, header},
};
use serde_json::Value;
use sqlx::PgPool;
use time::OffsetDateTime;
use tower::ServiceExt as _;
use uuid::Uuid;

const SECRET: &str = "groupware-files-test-secret-0123456789abcdef";
const ORIGIN: &str = "http://portal:8080";
const ORG: &str = "a1000000-0000-4000-8000-000000000001";
const EMPLOYEE: &str = "a2000000-0000-4000-8000-000000000001";
const BOUNDARY: &str = "files-upload-test";

#[derive(Clone, FromRef)]
struct State {
    db: PgPool,
    config: Arc<Config>,
}

/// 시험마다 따로 쓰는 저장소 루트(표식 포함). 끝나면 지운다.
struct FileRoot(PathBuf);

impl FileRoot {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("ax-groupware-files-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(".ax-storage-marker"), b"").unwrap();
        Self(root)
    }

    /// 저장소 안의 파일(표식 제외) 이름. 임시 파일도 센다.
    fn objects(&self) -> Vec<String> {
        fn walk(dir: &Path, out: &mut Vec<String>) {
            for entry in fs::read_dir(dir).unwrap() {
                let entry = entry.unwrap();
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, out);
                } else if entry.file_name() != ".ax-storage-marker" {
                    out.push(entry.file_name().into_string().unwrap());
                }
            }
        }
        let mut out = Vec::new();
        walk(&self.0, &mut out);
        out
    }
}

impl Drop for FileRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn config(file_root: &Path) -> Config {
    let file_root = file_root.to_str().unwrap().to_owned();
    Config::from_lookup(|key| match key {
        "APP_PROFILE" => Some("test".to_owned()),
        "APP_ORIGIN" => Some(ORIGIN.to_owned()),
        "DATABASE_URL" => Some("postgres://unused".to_owned()),
        "BETTER_AUTH_SECRET" => Some(SECRET.to_owned()),
        "OIDC_CLIENT_SECRET" => Some("unused".to_owned()),
        "OIDC_ISSUER" => Some("http://oidc.invalid/default".to_owned()),
        "FILE_ROOT" => Some(file_root.clone()),
        _ => None,
    })
    .unwrap()
}

/// 마이그레이션, HR_ADMIN 계정과 세션, 조직과 사원 하나. 세션 쿠키를 돌려준다.
async fn setup(pool: &PgPool) -> String {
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
        r#"INSERT INTO "user" (id, name, email, username)
             VALUES ('files-admin', 'files-admin', 'files-admin@example.invalid', 'files-admin');
           INSERT INTO account (id, account_id, provider_id, user_id, updated_at)
             VALUES ('files-admin-cred', 'files-admin', 'credential', 'files-admin', now());
           INSERT INTO app_users (id, issuer, subject, active, role_code, data_scope)
             VALUES ('d0000000-0000-4000-8000-0000000000f1', 'local-password', 'files-admin', 1, 'HR_ADMIN', 'ALL');
           INSERT INTO organizations (id, code, name) VALUES ('{ORG}', 'FILES', '첨부 시험 조직');
           INSERT INTO employees (id, employee_no, name, org_id, hire_date)
             VALUES ('{EMPLOYEE}', 'F001', '첨부 시험 사원', '{ORG}', '2026-01-01');"#
    ))
    .execute(pool)
    .await
    .unwrap();
    let token = format!("files-admin-{}", Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO session (id, token, user_id, expires_at, updated_at)
         VALUES ($1, $1, 'files-admin', $2, $3)",
    )
    .bind(&token)
    .bind(DbTime(OffsetDateTime::now_utc() + time::Duration::days(7)))
    .bind(DbTime(OffsetDateTime::now_utc() - time::Duration::days(1)))
    .execute(pool)
    .await
    .unwrap();
    format!("better-auth.session_token={}", cookie::sign(&token, SECRET))
}

fn upload(cookie: &str) -> Request<Body> {
    let png = fs::read(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/local-allowed.png"),
    )
    .unwrap();
    let mut body = format!(
        "--{BOUNDARY}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n"
    )
    .into_bytes();
    body.extend(png);
    body.extend(format!("\r\n--{BOUNDARY}--\r\n").into_bytes());
    Request::post(format!("/api/employees/{EMPLOYEE}/files"))
        .header(
            header::CONTENT_TYPE,
            format!("multipart/form-data; boundary={BOUNDARY}"),
        )
        .header(header::ORIGIN, ORIGIN)
        .header(header::COOKIE, cookie)
        .body(Body::from(body))
        .unwrap()
}

async fn rows(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM file_objects")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[sqlx::test]
async fn download_checks_fixture_profile_again(pool: PgPool) {
    let cookie = setup(&pool).await;
    let root = FileRoot::new();
    let upload_app = Router::from(ax_groupware::upload_router()).with_state(State {
        db: pool.clone(),
        config: Arc::new(config(&root.0)),
    });
    let response = upload_app.oneshot(upload(&cookie)).await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let id: Uuid = sqlx::query_scalar("SELECT id FROM file_objects WHERE scan_status = 'WAIVED'")
        .fetch_one(&pool)
        .await
        .unwrap();
    let download = |profile: &str| {
        let mut cfg = config(&root.0);
        cfg.profile = profile.to_owned();
        let app = Router::from(ax_groupware::router()).with_state(State {
            db: pool.clone(),
            config: Arc::new(cfg),
        });
        let request = Request::get(format!("/api/files/{id}/content"))
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap();
        app.oneshot(request)
    };
    for profile in ["local", "test"] {
        assert_eq!(download(profile).await.unwrap().status(), StatusCode::OK);
    }
    assert_eq!(
        download("production").await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
    sqlx::query("UPDATE file_objects SET scan_status = 'CLEAN' WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        download("production").await.unwrap().status(),
        StatusCode::OK
    );
}

/// insert가 진행 중일 때(1초 걸리는 트리거) 요청이 끊겨도 저장된 객체에는 첨부 행이 생긴다.
#[sqlx::test]
async fn cancel_during_insert_leaves_no_orphan_object(pool: PgPool) {
    let cookie = setup(&pool).await;
    sqlx::raw_sql(
        "CREATE FUNCTION files_test_slow_insert() RETURNS trigger LANGUAGE plpgsql AS
           $$ BEGIN PERFORM pg_sleep(1); RETURN NEW; END $$;
         CREATE TRIGGER files_test_slow_insert BEFORE INSERT ON file_objects
           FOR EACH ROW EXECUTE FUNCTION files_test_slow_insert();",
    )
    .execute(&pool)
    .await
    .unwrap();
    let root = FileRoot::new();
    let app = Router::from(ax_groupware::upload_router()).with_state(State {
        db: pool.clone(),
        config: Arc::new(config(&root.0)),
    });
    let request = tokio::spawn(app.oneshot(upload(&cookie)));
    // 객체가 게시되면(임시 파일 아님) insert가 트리거에서 멈춰 있다. 이때 요청을 버린다.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !root.objects().iter().any(|name| !name.ends_with(".tmp")) {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("object was never published");
    assert_eq!(rows(&pool).await, 0);
    request.abort();
    assert!(request.await.unwrap_err().is_cancelled());
    // 버려진 요청의 저장 작업이 끝나기를 기다린다(트리거 1초).
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while rows(&pool).await == 0 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    let objects = root.objects();
    assert_eq!(objects.len(), 1, "{objects:?}");
    assert_eq!(rows(&pool).await, 1, "orphan object {objects:?}");
    let key: String = sqlx::query_scalar("SELECT object_key FROM file_objects")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(key.ends_with(&objects[0]), "{key} {objects:?}");
}

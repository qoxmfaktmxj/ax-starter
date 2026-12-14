//! `chat_delivery.rs`, `chat_prune.rs`가 함께 쓰는 준비. TS `tests/integration/chat.test.ts`의 `beforeAll`과 도우미다.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used)]

use std::{fs, path::Path};

use ax_auth::policy;
use ax_groupware::chat;
use ax_kernel::{
    ApiProblem,
    actor::{Actor, DataScope},
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// 저장소 Drizzle 마이그레이션을 저널 순서대로 적용한다.
pub async fn setup(pool: &PgPool) {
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
}

pub const TAG: &str = "chatrs";

/// 가상 조직 하나와 직원/계정 5명(0은 HR_ADMIN, 나머지는 PURCHASER, 범위 SELF).
pub struct World {
    pub pool: PgPool,
    pub people: Vec<Uuid>,
    pub ctx: Vec<Actor>,
}

impl World {
    pub async fn new(pool: PgPool) -> Self {
        setup(&pool).await;
        let org = Uuid::new_v4();
        sqlx::query("INSERT INTO organizations (id, code, name) VALUES ($1, $2, '가상 채팅 조직')")
            .bind(org)
            .bind(TAG)
            .execute(&pool)
            .await
            .unwrap();
        let mut people = Vec::new();
        let mut ctx = Vec::new();
        for i in 0..5 {
            let person = Uuid::new_v4();
            let user = Uuid::new_v4();
            let role = if i == 0 { "HR_ADMIN" } else { "PURCHASER" };
            sqlx::query(
                "INSERT INTO employees (id, employee_no, name, org_id, hire_date, email)
                 VALUES ($1, $2, $3, $4, '2026-01-01', $5)",
            )
            .bind(person)
            .bind(format!("{TAG}{i}"))
            .bind(format!("가상채팅{TAG}{i}"))
            .bind(org)
            .bind(format!("{TAG}{i}@example.invalid"))
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO app_users (id, issuer, subject, employee_id, org_id, role_code, data_scope)
                 VALUES ($1, 'chat-test', $2, $3, $4, $5, 'SELF')",
            )
            .bind(user)
            .bind(user.to_string())
            .bind(person)
            .bind(org)
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
            people.push(person);
            ctx.push(Actor {
                actor_id: user,
                user_id: user.to_string(),
                session_id: "chat-test".to_owned(),
                role_code: role.to_owned(),
                data_scope: DataScope::SelfOnly,
                org_id: Some(org),
                employee_id: Some(person),
                permissions: policy::for_role(role).permissions,
                authz_version: 1,
                correlation_id: Uuid::new_v4(),
            });
        }
        Self { pool, people, ctx }
    }

    pub async fn change(&self, i: usize, cmd: Value) -> Result<Value, ApiProblem> {
        chat::change(&self.pool, &self.ctx[i], &cmd).await
    }

    /// TS `room()`: 0번이 1, 2번과 만든 방. 같은 요청 재전송은 같은 결과다.
    pub async fn room(&self) -> String {
        let cmd = json!({
            "action": "create", "requestId": Uuid::new_v4(), "title": "그룹 검증",
            "employeeIds": [self.people[1], self.people[2]]
        });
        let created = self.change(0, cmd.clone()).await.unwrap();
        assert_eq!(self.change(0, cmd).await.unwrap(), created);
        created["roomId"].as_str().unwrap().to_owned()
    }

    pub async fn send(&self, i: usize, room: &str, body: &str) -> Value {
        self.change(
            i,
            json!({"action": "send", "requestId": Uuid::new_v4(), "roomId": room, "body": body}),
        )
        .await
        .unwrap()
    }

    pub async fn invite(&self, room: &str, i: usize, history: &str, inviter: usize) {
        self.change(
            inviter,
            json!({"action": "invite", "requestId": Uuid::new_v4(), "roomId": room,
                   "employeeIds": [self.people[i]], "history": history}),
        )
        .await
        .unwrap();
    }

    pub async fn delivery(&self, i: usize, signal: chat::Signal) -> Option<Value> {
        chat::delivery(&self.pool, &self.ctx[i], &signal)
            .await
            .unwrap()
    }

    pub fn message(room: &str, seq: i64) -> chat::Signal {
        chat::Signal::Message {
            room_id: room.to_owned(),
            seq,
        }
    }

    /// 방 메시지 원문을 번호 순으로(조회 화면 대신 DB에서 바로 본다).
    pub async fn bodies(&self, room: &str) -> Vec<String> {
        sqlx::query_scalar("SELECT body FROM chat_messages WHERE room_id = $1::uuid ORDER BY seq")
            .bind(room)
            .fetch_all(&self.pool)
            .await
            .unwrap()
    }
}

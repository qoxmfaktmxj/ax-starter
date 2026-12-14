#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_groupware::chat::prune_expired`. TS `tests/integration/chat.test.ts`의 "keeps all pages permanently by
//! default, restricts policy changes and purges only expired bodies"에서 `pruneExpiredChat`, `chatDelivery`
//! 직접 호출을 옮긴다. 기대값은 TS `packages/server/chat/service.ts:390-406, 569-579`의 규칙이다.

mod chat_support;

use ax_groupware::chat;
use axum::http::StatusCode;
use chat_support::World;
use serde_json::json;
use sqlx::PgPool;
use uuid::Uuid;

async fn retention(pool: &PgPool) -> (i32, i32, bool) {
    sqlx::query_as(
        "SELECT days, version, expired_through IS NOT NULL FROM chat_retention WHERE id = 1",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[sqlx::test]
async fn prune_removes_only_expired_messages(pool: PgPool) {
    let w = World::new(pool).await;
    let id = w.room().await;
    let first =
        json!({"action": "send", "roomId": id, "requestId": Uuid::new_v4(), "body": "오래된 대화"});
    w.change(1, first.clone()).await.unwrap();
    sqlx::query(
        "UPDATE chat_messages SET sent_at = now() - interval '31 days' WHERE room_id = $1::uuid",
    )
    .bind(&id)
    .execute(&w.pool)
    .await
    .unwrap();
    for i in 0..3 {
        w.send(2, &id, &format!("recent-{i}")).await;
    }
    // 기본(영구 보관)에서는 지우지 않는다.
    assert_eq!(chat::prune_expired(&w.pool).await.unwrap(), 0);
    assert!(w.delivery(1, World::message(&id, 1)).await.is_some());

    let (_, version, _) = retention(&w.pool).await;
    let config =
        json!({"action": "retention", "days": 30, "version": version, "requestId": Uuid::new_v4()});
    assert_eq!(
        w.change(1, config.clone()).await.unwrap_err().status,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        w.change(0, config.clone()).await.unwrap(),
        json!({"days": 30, "version": version + 1})
    );
    // 30일 경계 밖 메시지는 더 보이지 않는다.
    assert_eq!(w.delivery(1, World::message(&id, 1)).await, None);
    assert!(w.delivery(1, World::message(&id, 2)).await.is_some());
    let mut stale = config.clone();
    stale["requestId"] = json!(Uuid::new_v4());
    assert_eq!(
        w.change(0, stale).await.unwrap_err().status,
        StatusCode::CONFLICT
    );

    // 영구 보관으로 돌려도 이미 지난 경계(expired_through)는 남는다.
    let mut back = config;
    back["days"] = json!(0);
    back["version"] = json!(version + 1);
    back["requestId"] = json!(Uuid::new_v4());
    w.change(0, back).await.unwrap();
    assert_eq!(retention(&w.pool).await, (0, version + 2, true));
    assert_eq!(w.delivery(1, World::message(&id, 1)).await, None);

    assert_eq!(chat::prune_expired(&w.pool).await.unwrap(), 1);
    assert_eq!(w.bodies(&id).await, ["recent-0", "recent-1", "recent-2"]);
    assert_eq!(chat::prune_expired(&w.pool).await.unwrap(), 0);
    // 같은 요청 ID 재전송은 저장한 결과다(지운 메시지를 다시 만들지 않는다).
    assert_eq!(
        w.change(1, first).await.unwrap(),
        json!({"roomId": id, "seq": 1})
    );
    assert_eq!(w.bodies(&id).await, ["recent-0", "recent-1", "recent-2"]);
}

/// 지운 것이 있을 때만 같은 트랜잭션에서 `{kind:"retention"}`을 알린다.
#[sqlx::test]
async fn prune_notifies_retention_only_when_rows_removed(pool: PgPool) {
    let w = World::new(pool).await;
    let id = w.room().await;
    w.send(1, &id, "old").await;
    sqlx::query("UPDATE chat_messages SET sent_at = now() - interval '31 days'")
        .execute(&w.pool)
        .await
        .unwrap();
    sqlx::query("UPDATE chat_retention SET days = 30 WHERE id = 1")
        .execute(&w.pool)
        .await
        .unwrap();
    let mut listener = sqlx::postgres::PgListener::connect_with(&w.pool)
        .await
        .unwrap();
    listener.listen("ax_chat_events").await.unwrap();
    assert_eq!(chat::prune_expired(&w.pool).await.unwrap(), 1);
    let notification = listener.recv().await.unwrap();
    assert_eq!(notification.payload(), r#"{"kind":"retention"}"#);
    assert_eq!(chat::prune_expired(&w.pool).await.unwrap(), 0);
    let next = tokio::time::timeout(std::time::Duration::from_millis(300), listener.recv()).await;
    assert!(next.is_err(), "no notification without removed rows");
}

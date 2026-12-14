#![allow(clippy::unwrap_used, clippy::expect_used)]

//! `ax_groupware::chat::delivery`. TS `tests/integration/chat.test.ts`의 `chatDelivery` 직접 호출
//! (초대 경계, 읽음, 방 알림, 멘션)을 옮긴다. 기대값은 TS `packages/server/chat/service.ts:157-216`의 규칙이다.

mod chat_support;

use ax_groupware::chat::{self, Signal};
use axum::http::StatusCode;
use chat_support::{TAG, World};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

/// TS "isolates rooms, preserves each invite's history boundary, unread counts and idempotency"의 전달 부분.
#[sqlx::test]
async fn delivery_follows_invite_boundary_and_read_receipts(pool: PgPool) {
    let w = World::new(pool).await;
    let id = w.room().await;
    w.send(1, &id, "초대 전").await;
    // 참여자가 아니면 보낼 것이 없다.
    assert_eq!(w.delivery(3, World::message(&id, 1)).await, None);
    w.invite(&id, 3, "sinceInvite", 0).await;
    w.invite(&id, 4, "all", 1).await;
    assert_eq!(w.delivery(3, World::message(&id, 1)).await, None);
    let before = w.delivery(4, World::message(&id, 1)).await.unwrap();
    assert_eq!(before["message"]["body"], "초대 전");
    // 4는 초대 때 마지막 번호까지 읽은 것으로 시작한다.
    assert_eq!(before["notify"], false);

    let after = w.send(2, &id, "초대 후").await;
    assert_eq!(after, json!({"roomId": id, "seq": 2}));
    let delivered = w.delivery(3, World::message(&id, 2)).await.unwrap();
    let room = &delivered["room"];
    assert_eq!(
        (
            delivered["type"].clone(),
            delivered["roomId"].clone(),
            delivered["notify"].clone()
        ),
        (json!("message"), json!(id), json!(true))
    );
    assert_eq!(
        (room["id"].clone(), room["unread"].clone()),
        (json!(id), json!(1))
    );
    let message = &delivered["message"];
    assert_eq!(
        (
            message["seq"].clone(),
            message["senderId"].clone(),
            message["mentioned"].clone()
        ),
        (json!(2), json!(w.people[2]), json!(false))
    );
    assert_eq!(message["sender"], format!("가상채팅{TAG}2"));
    assert!(message["sentAt"].as_str().unwrap().ends_with('Z'));
    // 보낸 사람에게는 알리지 않는다.
    assert_eq!(
        w.delivery(2, World::message(&id, 2)).await.unwrap()["notify"],
        false
    );
    // 없는 번호는 보낼 것이 없다.
    assert_eq!(w.delivery(3, World::message(&id, 3)).await, None);

    let receipt = json!({"roomId": id, "through": 2});
    assert_eq!(
        chat::mark_read(&w.pool, &w.ctx[3], &receipt).await.unwrap(),
        json!({"ok": true})
    );
    let read = Signal::Read {
        room_id: Some(id.clone()),
        employee_id: w.people[3].to_string(),
    };
    let rooms = w.delivery(3, read.clone()).await.unwrap();
    assert_eq!(rooms["type"], "rooms");
    assert_eq!(
        (rooms["room"]["id"].clone(), rooms["room"]["unread"].clone()),
        (json!(id), json!(0))
    );
    assert_eq!(w.delivery(4, read).await, None);
    assert_eq!(
        w.delivery(
            3,
            Signal::Read {
                room_id: None,
                employee_id: w.people[3].to_string()
            }
        )
        .await,
        Some(json!({"type": "rooms"}))
    );
    assert_eq!(
        w.delivery(1, Signal::Retention).await,
        Some(json!({"type": "sync"}))
    );
    let changed = w
        .delivery(
            4,
            Signal::Room {
                room_id: id.clone(),
            },
        )
        .await
        .unwrap();
    assert_eq!(
        (changed["type"].clone(), changed["roomId"].clone()),
        (json!("room"), json!(id))
    );
    assert_eq!(changed["room"]["unread"], 1);
    assert_eq!(
        w.delivery(
            3,
            Signal::Room {
                room_id: Uuid::new_v4().to_string()
            }
        )
        .await,
        None
    );
}

/// TS "persists each member's room mode and resolves mentions only from eligible room participants".
#[sqlx::test]
async fn delivery_applies_room_mode_and_mentions(pool: PgPool) {
    let w = World::new(pool).await;
    let id = w.room().await;
    let another = w.room().await;
    let notify = async |i: usize, body: &str, room: &str| -> Value {
        let seq = w.send(0, room, body).await["seq"].as_i64().unwrap();
        w.delivery(i, World::message(room, seq)).await.unwrap()
    };
    let token = |i: usize| format!("@가상채팅{TAG}{i}[{TAG}{i}]");
    let first = notify(1, "일반 메시지", &id).await;
    assert_eq!(
        (
            first["notify"].clone(),
            first["room"]["notificationMode"].clone()
        ),
        (json!(true), json!("all"))
    );

    let request = Uuid::new_v4();
    let pref = json!({"action": "notifications", "roomId": id, "mode": "mentions", "version": 1, "requestId": request});
    let saved = w.change(1, pref.clone()).await.unwrap();
    assert_eq!(saved, json!({"roomId": id, "version": 2}));
    assert_eq!(w.change(1, pref.clone()).await.unwrap(), saved);
    let mut stale = pref.clone();
    stale["mode"] = json!("off");
    stale["requestId"] = json!(Uuid::new_v4());
    assert_eq!(
        w.change(1, stale).await.unwrap_err().status,
        StatusCode::CONFLICT
    );
    assert_eq!(
        w.change(3, pref.clone()).await.unwrap_err().status,
        StatusCode::NOT_FOUND
    );
    // 알림 설정 변경은 그 직원에게만 방 요약을 보낸다.
    let signal = Signal::Notifications {
        room_id: id.clone(),
        employee_id: w.people[1].to_string(),
    };
    let summary = w.delivery(1, signal.clone()).await.unwrap();
    assert_eq!(
        (
            summary["type"].clone(),
            summary["room"]["notificationVersion"].clone()
        ),
        (json!("rooms"), json!(2))
    );
    assert_eq!(w.delivery(2, signal).await, None);

    let plain = notify(1, "일반 메시지", &id).await;
    assert_eq!(
        (
            plain["notify"].clone(),
            plain["message"]["mentioned"].clone()
        ),
        (json!(false), json!(false))
    );
    assert_eq!(notify(1, &token(2), &id).await["notify"], false);
    assert_eq!(
        notify(1, &format!("mail{}", token(1)), &id).await["notify"],
        false
    );
    let all = [token(1), token(1), token(2), token(3)].join(" ");
    let mentioned = notify(1, &all, &id).await;
    assert_eq!(
        (
            mentioned["notify"].clone(),
            mentioned["message"]["mentioned"].clone()
        ),
        (json!(true), json!(true))
    );
    let mut ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT unnest(mentioned_employee_ids) FROM chat_messages WHERE room_id = $1::uuid AND seq = 5",
    )
    .bind(&id)
    .fetch_all(&w.pool)
    .await
    .unwrap();
    ids.sort();
    let mut expected = vec![w.people[1], w.people[2]];
    expected.sort();
    // 방 참여자가 아닌 3번은 멘션되지 않는다.
    assert_eq!(ids, expected);
    let elsewhere = notify(1, "다른 방", &another).await;
    assert_eq!(
        (
            elsewhere["notify"].clone(),
            elsewhere["room"]["notificationMode"].clone()
        ),
        (json!(true), json!("all"))
    );
    assert_eq!(notify(2, "다른 수신자", &id).await["notify"], true);

    let mut off = pref;
    off["mode"] = json!("off");
    off["version"] = json!(2);
    off["requestId"] = json!(Uuid::new_v4());
    w.change(1, off).await.unwrap();
    let muted = notify(1, &token(1), &id).await;
    assert_eq!(
        (
            muted["notify"].clone(),
            muted["message"]["mentioned"].clone(),
            muted["room"]["notificationVersion"].clone(),
            muted["room"]["notificationMode"].clone()
        ),
        (json!(false), json!(true), json!(3), json!("off"))
    );
    let last = notify(1, "일반", &id).await;
    assert_eq!(
        (last["notify"].clone(), last["room"]["unread"].clone()),
        (json!(false), json!(8))
    );
}

/// 계정이 채팅 명부에서 빠지면(휴직) 전달 대신 403이다(TS `actor()`).
#[sqlx::test]
async fn delivery_rechecks_chat_account(pool: PgPool) {
    let w = World::new(pool).await;
    let id = w.room().await;
    w.send(0, &id, "확인").await;
    sqlx::query("UPDATE employees SET status = 'LEAVE' WHERE id = $1")
        .bind(w.people[1])
        .execute(&w.pool)
        .await
        .unwrap();
    let problem = chat::delivery(&w.pool, &w.ctx[1], &World::message(&id, 1))
        .await
        .unwrap_err();
    assert_eq!(
        (problem.status, problem.message.as_str()),
        (StatusCode::FORBIDDEN, "채팅을 사용할 권한이 없습니다.")
    );
    assert!(w.delivery(2, World::message(&id, 1)).await.is_some());
    assert_eq!(w.bodies(&id).await, ["확인"]);
}

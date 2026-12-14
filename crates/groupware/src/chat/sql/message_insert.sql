-- chat/service.ts:456-462 메시지 저장.
INSERT INTO chat_messages (room_id, sender_id, seq, body, mentioned_employee_ids)
VALUES ($1, $2, $3, $4, $5)

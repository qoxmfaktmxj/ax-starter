-- chat/service.ts:569-579 pruneExpiredChat(): 경계 이전 메시지를 1000건씩 지운다(잠긴 행은 건너뛴다).
DELETE FROM chat_messages m USING
  (SELECT room_id, seq FROM chat_messages
    WHERE sent_at <= CASE WHEN $1::int = 30
                          THEN greatest(statement_timestamp() - interval '30 days', $2::text::timestamptz)
                          ELSE $2::text::timestamptz END
    ORDER BY sent_at LIMIT 1000 FOR UPDATE SKIP LOCKED) old
WHERE m.room_id = old.room_id AND m.seq = old.seq

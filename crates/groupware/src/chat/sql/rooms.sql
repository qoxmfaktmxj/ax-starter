-- chat/service.ts:119-154 roomSummaries(). $2가 있으면 그 방만 본다.
-- 보이는 메시지 경계(chat/service.ts:251-258 expiration): 30일이면 greatest(30일 전, expired_through),
-- 아니면 expired_through. 경계가 없으면(NULL) 비교 결과가 NULL이라 IS NOT FALSE로 모두 보인다.
SELECT r.id, r.title,
       (SELECT count(*)::int FROM chat_messages m
         WHERE m.room_id = r.id AND m.seq > cm.read_seq AND m.seq >= cm.from_seq AND m.sender_id <> $1
           AND (m.sent_at > CASE WHEN $3::int = 30
                                 THEN greatest(statement_timestamp() - interval '30 days', $4::text::timestamptz)
                                 ELSE $4::text::timestamptz END) IS NOT FALSE) AS "unread!",
       cm.notification_mode, cm.notification_version
FROM chat_rooms r
JOIN chat_members cm ON r.id = cm.room_id
WHERE cm.employee_id = $1 AND ($2::uuid IS NULL OR r.id = $2)
ORDER BY r.updated_at DESC, r.id ASC

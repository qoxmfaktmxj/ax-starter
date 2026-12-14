-- chat/service.ts:301-314 방 메시지 최신 51건. 보낸 시각은 JS Date ISO 문자열(밀리초 내림)이다.
SELECT m.seq, m.sender_id, e.name AS sender, m.body,
       to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sent_at!"
FROM chat_messages m
JOIN employees e ON e.id = m.sender_id
WHERE m.room_id = $1 AND m.seq >= $2 AND ($3::int IS NULL OR m.seq < $3)
  AND (m.sent_at > CASE WHEN $4::int = 30
                        THEN greatest(statement_timestamp() - interval '30 days', $5::text::timestamptz)
                        ELSE $5::text::timestamptz END) IS NOT FALSE
ORDER BY m.seq DESC
LIMIT 51

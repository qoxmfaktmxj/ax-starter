-- chat/service.ts:189-202 chatDelivery: 알릴 메시지 한 건과 수신자 멘션 여부.
SELECT m.seq, m.sender_id, e.name AS sender, m.body,
       to_char(m.sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "sent_at!",
       $3::uuid = ANY(m.mentioned_employee_ids) AS "mentioned!"
FROM chat_messages m
JOIN employees e ON e.id = m.sender_id
WHERE m.room_id = $1 AND m.seq = $2
  AND (m.sent_at > CASE WHEN $4::int = 30
                        THEN greatest(statement_timestamp() - interval '30 days', $5::text::timestamptz)
                        ELSE $5::text::timestamptz END) IS NOT FALSE

-- mail/service.ts:156-160: SMTP 결과를 기록한다.
UPDATE sent_mail SET state = $2
WHERE id = $1
RETURNING id, recipient, subject, state,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "date!",
          floor(extract(epoch FROM created_at) * 1000)::int8 AS "created_ms!"

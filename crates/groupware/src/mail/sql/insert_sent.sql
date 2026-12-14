-- mail/service.ts:109-118: 보내기 전에 submitting으로 예약한다.
INSERT INTO sent_mail (owner_id, request_id, sender, recipient, subject, body, in_reply_to, state)
VALUES ($1, $2::text::uuid, $3, $4, $5, $6, $7, 'submitting')
RETURNING id, recipient, subject, state,
          to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "date!",
          floor(extract(epoch FROM created_at) * 1000)::int8 AS "created_ms!"

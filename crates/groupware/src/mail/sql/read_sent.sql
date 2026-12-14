-- mail/service.ts:68-77 readMail(sent): 본인 발신 기록만 연다.
SELECT id, recipient, subject, body, state,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "date!",
       floor(extract(epoch FROM created_at) * 1000)::int8 AS "created_ms!"
FROM sent_mail
WHERE id = $1::text::uuid AND owner_id = $2

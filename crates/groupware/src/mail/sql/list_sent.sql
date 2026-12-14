-- mail/service.ts:42-55 listMail(sent): 한 쪽 25행, 다음 쪽 확인용으로 26행까지 읽는다.
SELECT id, recipient, subject, state,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "date!",
       floor(extract(epoch FROM created_at) * 1000)::int8 AS "created_ms!"
FROM sent_mail
WHERE owner_id = $1
ORDER BY created_at DESC, id DESC
OFFSET $2 LIMIT 26

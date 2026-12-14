-- mail/service.ts:89-97: 같은 계정, 같은 요청 ID의 발신 기록. 요청 ID는 원문을 uuid로 바꿔 비교한다(TS와 같다).
SELECT id, recipient, subject, body, in_reply_to, state,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "date!",
       floor(extract(epoch FROM created_at) * 1000)::int8 AS "created_ms!"
FROM sent_mail
WHERE owner_id = $1 AND request_id = $2::text::uuid

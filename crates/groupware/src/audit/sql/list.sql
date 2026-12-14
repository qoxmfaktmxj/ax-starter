-- audit/service.ts:20-31 listAuditEvents. 시각은 JS toISOString 형식(UTC, 밀리초 3자리)으로 낸다.
-- 경계는 drizzle이 보내는 것과 같은 ISO 문자열을 timestamptz로 바꿔 비교한다(포함 경계).
SELECT id, actor_id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurred_at!",
       correlation_id, action, outcome, subject_ids, source, client, changed_fields
FROM audit_events
WHERE ($1::text IS NULL OR occurred_at >= $1::text::timestamptz)
  AND ($2::text IS NULL OR occurred_at <= $2::text::timestamptz)
ORDER BY occurred_at DESC
LIMIT $3

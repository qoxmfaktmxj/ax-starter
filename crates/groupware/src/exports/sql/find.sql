-- exports/service.ts:31-40, :84-93 같은 actor, 같은 요청 ID의 출력 작업.
SELECT id, payload_hash, authz_version, status
FROM export_jobs
WHERE actor_id = $1 AND idempotency_key = $2
LIMIT 1

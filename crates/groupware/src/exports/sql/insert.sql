-- exports/service.ts:57-69. owner는 넣지 않는다(기본값 export_owner()가 정한다).
INSERT INTO export_jobs (actor_id, idempotency_key, payload_hash, format, request, authz_version)
VALUES ($1, $2, $3, $4, $5, $6)
RETURNING id

-- exports/service.ts:113-118, :132-137 요청한 actor의 출력 작업. 시각은 JS Date처럼 밀리초로 자른다.
SELECT id, status, format, floor(extract(epoch FROM snapshot_at) * 1000)::int8 AS snapshot_ms,
       error_code, artifact_id, authz_version, subject_ids,
       (status = 'FAILED' AND attempts < 4) AS "retrying!"
FROM export_jobs
WHERE id = $1 AND actor_id = $2
LIMIT 1

-- 출력 접수 제한(spec D12, Task 9.1): 진행 중(PENDING, RUNNING)이거나 재시도를 기다리는(FAILED, attempts < 4) 작업 수.
SELECT count(*)::int AS "count!"
FROM export_jobs
WHERE actor_id = $1
  AND (status IN ('PENDING', 'RUNNING') OR (status = 'FAILED' AND attempts < 4))

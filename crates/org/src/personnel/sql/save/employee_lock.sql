-- personnel/service.ts:247-251. 기록 대상 사원(삭제하지 않은 사원).
SELECT "id", "status"
FROM "employees"
WHERE "id" = $1 AND "deleted_at" IS NULL
FOR UPDATE

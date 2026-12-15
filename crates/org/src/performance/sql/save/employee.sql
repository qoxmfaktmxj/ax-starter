-- performance/service.ts:169-188 평가 조직의 활성 사원.
SELECT "id", "name", "employee_no" FROM "employees"
WHERE "org_id" = $1 AND "employee_no" = $2 AND "status" = 'ACTIVE' AND "deleted_at" IS NULL
FOR SHARE

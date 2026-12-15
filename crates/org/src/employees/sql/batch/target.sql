-- employees/service.ts:279-293 저장 대상 사원 잠금. $2, $3은 scope_filter의 조직, 사원(ALL은 둘 다 NULL).
SELECT "id", "status", "row_version"
FROM "employees"
WHERE "id" = $1 AND "deleted_at" IS NULL
  AND ($2::uuid IS NULL OR "org_id" = $2)
  AND ($3::uuid IS NULL OR "id" = $3)
LIMIT 1
FOR UPDATE

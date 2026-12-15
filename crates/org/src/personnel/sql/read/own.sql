-- personnel/service.ts:92-105. 본인 사원(계정의 조직에 속한 재직 사원).
SELECT "employees"."id", "employees"."employee_no", "employees"."name",
       "organizations"."name" AS "org_name!", "employees"."status"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."id" = $1 AND "employees"."org_id" = $2
  AND "employees"."status" = 'ACTIVE' AND "employees"."deleted_at" IS NULL

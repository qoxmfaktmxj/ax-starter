-- hr-register/service.ts:137-146. 고른 사원(삭제하지 않은 사원).
SELECT "employees"."id", "employees"."employee_no", "employees"."name", "employees"."row_version",
       "employees"."org_id", "organizations"."name" AS "org_name!", "employees"."position"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."id" = $1 AND "employees"."deleted_at" IS NULL

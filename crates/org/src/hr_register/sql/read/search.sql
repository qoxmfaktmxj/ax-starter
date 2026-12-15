-- hr-register/service.ts:116-133. $1은 likeContains 패턴이다. 삭제한 사원은 빼고 사번 순 50명.
SELECT "employees"."id", "employees"."employee_no", "employees"."name", "employees"."row_version",
       "employees"."org_id", "organizations"."name" AS "org_name!", "employees"."position"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."deleted_at" IS NULL
  AND ("employees"."employee_no" ILIKE $1 OR "employees"."name" ILIKE $1)
ORDER BY "employees"."employee_no"
LIMIT 50

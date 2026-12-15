-- personnel/service.ts:133-145. 관리 보기의 대상 사원(삭제하지 않은 사원).
SELECT "employees"."id", "employees"."employee_no", "employees"."name",
       "organizations"."name" AS "org_name!", "employees"."status"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."id" = $1 AND "employees"."deleted_at" IS NULL

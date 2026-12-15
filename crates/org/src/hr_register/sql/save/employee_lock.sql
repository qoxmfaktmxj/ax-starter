-- hr-register/service.ts:191-199. 발령 대상 사원(삭제하지 않은 사원)을 사원 행만 잠근다.
SELECT "employees"."id", "employees"."row_version", "employees"."hire_date",
       "employees"."status", "employees"."org_id", "organizations"."name" AS "org_name!",
       "employees"."position"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."id" = $1 AND "employees"."deleted_at" IS NULL
FOR UPDATE OF "employees"

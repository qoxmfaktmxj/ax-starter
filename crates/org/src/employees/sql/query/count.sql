-- employees/service.ts:100-107 queryEmployees 건수. 10001행에서 멈춘다. 조건은 rows.sql의 $1-$6과 같다.
SELECT count(*)::int AS "count!"
FROM (
  SELECT "employees"."id" FROM "employees"
  WHERE "employees"."deleted_at" IS NULL
    AND ($1::uuid IS NULL OR "employees"."org_id" = $1)
    AND ($2::uuid IS NULL OR "employees"."id" = $2)
    AND ($3::text IS NULL OR "employees"."employee_no" ILIKE $3)
    AND ($4::text IS NULL OR "employees"."name" ILIKE $4)
    AND ($5::uuid IS NULL OR "employees"."org_id" = $5)
    AND ($6::text IS NULL OR "employees"."status" = $6)
  LIMIT 10001
) AS "bounded_employees"

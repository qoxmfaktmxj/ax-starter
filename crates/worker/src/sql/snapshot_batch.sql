-- exports/processor.ts:42-56 exportWhere, :85-100 ensureSnapshot 배치(사원 id 순서로 200건).
-- $1, $2는 scope_filter의 조직, 사원(ALL은 둘 다 NULL). $3은 selectedIds, $4~$7은 조회 조건, $8은 직전 배치의 마지막 id.
-- monthly_salary는 ax_org current_salary_sql()의 $tz를 $9로 바꾼 것과 같다(tests/exports.rs가 확인한다).
SELECT "employees"."id", "employees"."employee_no", "employees"."name", "employees"."org_id",
       "organizations"."name" AS "org_name!", "employees"."position",
       "employees"."hire_date"::text AS "hire_date!", "employees"."status", "employees"."email",
       (
    select "payroll_profiles"."monthly_salary" from "payroll_profiles"
    where "payroll_profiles"."employee_id" = "employees"."id" and "payroll_profiles"."status" = 'ACTIVE'
      and "payroll_profiles"."effective_from" <= least((current_timestamp at time zone $9)::date, "employees"."retired_on")
    order by "payroll_profiles"."effective_from" desc limit 1
  )::text AS "monthly_salary",
       "employees"."row_version"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."deleted_at" IS NULL
  AND ($1::uuid IS NULL OR "employees"."org_id" = $1)
  AND ($2::uuid IS NULL OR "employees"."id" = $2)
  AND ($3::uuid[] IS NULL OR "employees"."id" = ANY($3))
  AND ($4::text IS NULL OR "employees"."employee_no" ILIKE $4)
  AND ($5::text IS NULL OR "employees"."name" ILIKE $5)
  AND ($6::uuid IS NULL OR "employees"."org_id" = $6)
  AND ($7::text IS NULL OR "employees"."status" = $7)
  AND ($8::uuid IS NULL OR "employees"."id" > $8)
ORDER BY "employees"."id"
LIMIT 200

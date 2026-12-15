-- employees/service.ts:149-190 getEmployee. $2, $3은 scope_filter의 조직, 사원(ALL은 둘 다 NULL).
-- monthly_salary는 salary_sql.rs current_salary_sql()의 $tz를 $4로 바꾼 것과 같다(read.rs 시험이 확인한다).
SELECT "employees"."id", "employees"."employee_no", "employees"."name", "employees"."org_id",
       "organizations"."name" AS "org_name!", "employees"."position",
       "employees"."hire_date"::text AS "hire_date!", "employees"."status",
       "employees"."retired_on"::text AS "retired_on", "employees"."email",
       (
    select "payroll_profiles"."monthly_salary" from "payroll_profiles"
    where "payroll_profiles"."employee_id" = "employees"."id" and "payroll_profiles"."status" = 'ACTIVE'
      and "payroll_profiles"."effective_from" <= least((current_timestamp at time zone $4)::date, "employees"."retired_on")
    order by "payroll_profiles"."effective_from" desc limit 1
  )::text AS "monthly_salary",
       "employees"."row_version"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."id" = $1 AND "employees"."deleted_at" IS NULL
  AND ($2::uuid IS NULL OR "employees"."org_id" = $2)
  AND ($3::uuid IS NULL OR "employees"."id" = $3)
LIMIT 1

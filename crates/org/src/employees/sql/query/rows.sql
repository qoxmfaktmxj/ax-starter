-- employees/service.ts:84-120 queryEmployees 목록. $1, $2는 scope_filter의 조직, 사원(ALL은 둘 다 NULL).
-- $3, $4는 like_contains 패턴(사번, 이름), $5 조직, $6 상태(빈 조건은 NULL).
-- $7-$10은 정렬 두 칸의 (열, 방향)이고 없으면 NULL이다. 맞지 않는 CASE는 NULL이라 순서에 영향이 없다.
-- 마지막 정렬은 id 오름차순이다. monthly_salary는 salary_sql.rs current_salary_sql()의 $tz를 $13으로 바꾼 것과 같다.
SELECT "employees"."id", "employees"."employee_no", "employees"."name", "employees"."org_id",
       "organizations"."name" AS "org_name!", "employees"."position",
       "employees"."hire_date"::text AS "hire_date!", "employees"."status",
       "employees"."retired_on"::text AS "retired_on", "employees"."email",
       (
    select "payroll_profiles"."monthly_salary" from "payroll_profiles"
    where "payroll_profiles"."employee_id" = "employees"."id" and "payroll_profiles"."status" = 'ACTIVE'
      and "payroll_profiles"."effective_from" <= least((current_timestamp at time zone $13)::date, "employees"."retired_on")
    order by "payroll_profiles"."effective_from" desc limit 1
  )::text AS "monthly_salary",
       "employees"."row_version"
FROM "employees"
INNER JOIN "organizations" ON "organizations"."id" = "employees"."org_id"
WHERE "employees"."deleted_at" IS NULL
  AND ($1::uuid IS NULL OR "employees"."org_id" = $1)
  AND ($2::uuid IS NULL OR "employees"."id" = $2)
  AND ($3::text IS NULL OR "employees"."employee_no" ILIKE $3)
  AND ($4::text IS NULL OR "employees"."name" ILIKE $4)
  AND ($5::uuid IS NULL OR "employees"."org_id" = $5)
  AND ($6::text IS NULL OR "employees"."status" = $6)
ORDER BY
  CASE WHEN $7::text = 'employeeNo' AND $8::text = 'asc' THEN "employees"."employee_no" END ASC,
  CASE WHEN $7::text = 'employeeNo' AND $8::text = 'desc' THEN "employees"."employee_no" END DESC,
  CASE WHEN $7::text = 'name' AND $8::text = 'asc' THEN "employees"."name" END ASC,
  CASE WHEN $7::text = 'name' AND $8::text = 'desc' THEN "employees"."name" END DESC,
  CASE WHEN $7::text = 'orgId' AND $8::text = 'asc' THEN "employees"."org_id" END ASC,
  CASE WHEN $7::text = 'orgId' AND $8::text = 'desc' THEN "employees"."org_id" END DESC,
  CASE WHEN $7::text = 'hireDate' AND $8::text = 'asc' THEN "employees"."hire_date" END ASC,
  CASE WHEN $7::text = 'hireDate' AND $8::text = 'desc' THEN "employees"."hire_date" END DESC,
  CASE WHEN $7::text = 'status' AND $8::text = 'asc' THEN "employees"."status" END ASC,
  CASE WHEN $7::text = 'status' AND $8::text = 'desc' THEN "employees"."status" END DESC,
  CASE WHEN $9::text = 'employeeNo' AND $10::text = 'asc' THEN "employees"."employee_no" END ASC,
  CASE WHEN $9::text = 'employeeNo' AND $10::text = 'desc' THEN "employees"."employee_no" END DESC,
  CASE WHEN $9::text = 'name' AND $10::text = 'asc' THEN "employees"."name" END ASC,
  CASE WHEN $9::text = 'name' AND $10::text = 'desc' THEN "employees"."name" END DESC,
  CASE WHEN $9::text = 'orgId' AND $10::text = 'asc' THEN "employees"."org_id" END ASC,
  CASE WHEN $9::text = 'orgId' AND $10::text = 'desc' THEN "employees"."org_id" END DESC,
  CASE WHEN $9::text = 'hireDate' AND $10::text = 'asc' THEN "employees"."hire_date" END ASC,
  CASE WHEN $9::text = 'hireDate' AND $10::text = 'desc' THEN "employees"."hire_date" END DESC,
  CASE WHEN $9::text = 'status' AND $10::text = 'asc' THEN "employees"."status" END ASC,
  CASE WHEN $9::text = 'status' AND $10::text = 'desc' THEN "employees"."status" END DESC,
  "employees"."id" ASC
LIMIT $11 OFFSET $12

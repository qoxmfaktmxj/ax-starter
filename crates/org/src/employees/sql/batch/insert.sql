-- employees/service.ts:372-376 등록. 입사일과 급여는 TS처럼 문자열을 DB가 읽는다.
INSERT INTO "employees"
  ("id", "employee_no", "name", "org_id", "position", "hire_date", "status", "email", "monthly_salary")
VALUES ($1, $2, $3, $4, $5, $6::text::date, $7, $8, $9::text::numeric)

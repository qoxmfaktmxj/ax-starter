-- recruiting/service.ts:298-310 사원 원장 등록. 입사일은 TS처럼 문자열을 DB가 읽는다. 사번이 겹치면 행이 없다.
INSERT INTO "employees" ("employee_no", "name", "email", "org_id", "position", "hire_date", "status")
VALUES ($1, $2, $3, $4, $5, $6::text::date, 'ACTIVE')
ON CONFLICT ("employee_no") DO NOTHING
RETURNING "id"

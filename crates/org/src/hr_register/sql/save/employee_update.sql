-- hr-register/service.ts:289-297. 발령 뒤 사원의 조직, 직책, 행 버전.
UPDATE "employees"
SET "org_id" = $2, "position" = $3, "row_version" = $4, "updated_at" = $5
WHERE "id" = $1

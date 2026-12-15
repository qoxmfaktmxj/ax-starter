-- retirement/service.ts:307-313 퇴직 처리. 행 버전은 호출 측이 잠그고 읽은 값의 다음이다.
UPDATE "employees"
SET "status" = 'RETIRED', "retired_on" = $2, "row_version" = $3, "updated_at" = $4
WHERE "id" = $1

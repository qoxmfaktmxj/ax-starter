-- organization/service.ts:235-242 계정 연결. 행 버전은 호출 측이 확인한 값 + 1, 권한 버전은 1 올린다.
UPDATE app_users
SET employee_id = $2, row_version = $3, authz_version = authz_version + 1
WHERE id = $1

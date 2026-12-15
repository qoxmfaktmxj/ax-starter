-- organization/service.ts:229-233. 조직장 지정 또는 공석.
UPDATE organizations SET manager_employee_id = $2, row_version = $3 WHERE id = $1

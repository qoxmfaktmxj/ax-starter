-- organization/service.ts:118-128. 조직장은 같은 조직의 삭제되지 않은 재직 사원만 보인다.
SELECT id, employee_no, name, org_id, status
FROM employees
WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE' AND deleted_at IS NULL

-- service.ts:170-179 조직의 재직 사원.
SELECT id, name, employee_no
FROM employees
WHERE org_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL
ORDER BY employee_no

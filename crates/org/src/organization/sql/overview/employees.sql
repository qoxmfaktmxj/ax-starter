-- organization/service.ts:157-161.
SELECT id, employee_no, name, org_id, status
FROM employees
WHERE deleted_at IS NULL
ORDER BY employee_no ASC

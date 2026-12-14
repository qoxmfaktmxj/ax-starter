-- approvals/service.ts:213-232 eligibleEmployee(writing = false). 계정의 조직에 속한 삭제되지 않은 재직 사원.
SELECT id, org_id
FROM employees
WHERE id = $1 AND org_id = $2 AND status = 'ACTIVE' AND deleted_at IS NULL

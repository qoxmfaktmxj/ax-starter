-- service.ts:53-60 requireEmployee: 조직의 재직 사원을 FOR SHARE로 확인한다.
SELECT id
FROM employees
WHERE org_id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL AND id = $2
FOR SHARE

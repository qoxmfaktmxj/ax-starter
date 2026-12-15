-- organization/service.ts:202-206. 연결할 사원(삭제되지 않은 사원).
SELECT org_id, status FROM employees WHERE id = $1 AND deleted_at IS NULL FOR UPDATE

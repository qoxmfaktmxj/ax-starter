-- chat/service.ts:48-66 actor(): 연결된 직원이 재직(ACTIVE) 중이고 삭제되지 않았다.
SELECT EXISTS (
  SELECT 1 FROM employees WHERE id = $1 AND status = 'ACTIVE' AND deleted_at IS NULL
) AS "active!"

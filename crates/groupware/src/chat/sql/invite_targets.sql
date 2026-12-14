-- chat/service.ts:332-336 초대 대상 중 채팅 명부에 있는 직원(FOR SHARE OF employees).
SELECT e.id
FROM employees e
WHERE e.status = 'ACTIVE' AND e.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM app_users u
               WHERE u.employee_id = e.id AND u.active = 1 AND u.role_code = ANY($2))
  AND e.id = ANY($1)
FOR SHARE OF e

-- chat/service.ts:264-279 사람 찾기: 채팅 명부(재직, 채팅 역할의 활성 계정) 중 본인 밖, 이름/사번 부분 일치 또는 메일 전체 일치.
SELECT e.id, e.name, e.employee_no, o.name AS organization
FROM employees e
JOIN organizations o ON o.id = e.org_id
WHERE e.status = 'ACTIVE' AND e.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM app_users u
               WHERE u.employee_id = e.id AND u.active = 1 AND u.role_code = ANY($3))
  AND e.id <> $1
  AND (strpos(lower(e.name), lower($2)) > 0 OR strpos(lower(e.employee_no), lower($2)) > 0
       OR lower(e.email) = lower($2))
ORDER BY e.name ASC, e.employee_no ASC
LIMIT 31

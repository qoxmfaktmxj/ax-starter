-- chat/service.ts:367-377 멘션 후보: 방 참여자 중 사번이 본문에 있고 채팅 명부에 있는 직원.
SELECT e.id, e.name, e.employee_no
FROM chat_members cm
JOIN employees e ON e.id = cm.employee_id
WHERE cm.room_id = $1 AND e.employee_no = ANY($2)
  AND e.status = 'ACTIVE' AND e.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM app_users u
               WHERE u.employee_id = e.id AND u.active = 1 AND u.role_code = ANY($3))

-- chat/service.ts:295-300 방 참여자와 멘션 가능 여부(채팅 명부 조건).
SELECT e.id, e.name, e.employee_no,
       (e.status = 'ACTIVE' AND e.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM app_users u
                     WHERE u.employee_id = e.id AND u.active = 1 AND u.role_code = ANY($2))) AS "mentionable!"
FROM chat_members cm
JOIN employees e ON e.id = cm.employee_id
WHERE cm.room_id = $1
ORDER BY e.name ASC, e.employee_no ASC

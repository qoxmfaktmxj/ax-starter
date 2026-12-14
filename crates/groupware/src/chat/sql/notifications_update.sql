-- chat/service.ts:424-442 방 알림 변경(버전이 같을 때만).
UPDATE chat_members
SET notification_mode = $1, notification_version = notification_version + 1
WHERE room_id = $2 AND employee_id = $3 AND notification_version = $4
RETURNING notification_version

-- chat/service.ts:553-563 읽음 위치를 앞으로만 옮긴다.
UPDATE chat_members
SET read_seq = $1
WHERE room_id = $2 AND employee_id = $3 AND read_seq < $1
RETURNING employee_id

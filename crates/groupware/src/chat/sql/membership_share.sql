-- chat/service.ts:218-237 membership(): 참여 중인 방(FOR SHARE OF chat_rooms).
SELECT r.id, r.title, r.last_seq, cm.from_seq
FROM chat_rooms r
JOIN chat_members cm ON r.id = cm.room_id
WHERE r.id = $1 AND cm.employee_id = $2
FOR SHARE OF r

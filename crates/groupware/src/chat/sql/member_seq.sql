-- chat/service.ts:175-184 chatDelivery: 수신자의 참여 범위(FOR SHARE).
SELECT from_seq, read_seq
FROM chat_members
WHERE room_id = $1 AND employee_id = $2
FOR SHARE

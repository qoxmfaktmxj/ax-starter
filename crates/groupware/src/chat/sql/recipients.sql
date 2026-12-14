-- chat/service.ts:110-118 liveRecipients(): 접속 중인 직원 중 그 방 참여자.
SELECT employee_id FROM chat_members WHERE room_id = $1 AND employee_id = ANY($2)

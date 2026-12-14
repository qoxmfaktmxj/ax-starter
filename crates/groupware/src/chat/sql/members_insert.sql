-- chat/service.ts:343-353 참여자 추가(이미 있으면 그대로 둔다). 요청 순서대로 넣는다.
INSERT INTO chat_members (room_id, employee_id, from_seq, read_seq)
SELECT $1, employee_id, $3, $4 FROM unnest($2::uuid[]) WITH ORDINALITY AS t(employee_id, n)
ORDER BY n
ON CONFLICT DO NOTHING

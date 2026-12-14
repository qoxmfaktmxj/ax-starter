-- chat/service.ts:463-466 방의 마지막 번호와 갱신 시각.
UPDATE chat_rooms SET last_seq = $2, updated_at = clock_timestamp() WHERE id = $1

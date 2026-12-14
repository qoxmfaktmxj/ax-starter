-- chat/service.ts:415-418 새 대화방.
INSERT INTO chat_rooms (title) VALUES ($1) RETURNING id

-- chat/service.ts:238-250 policy(): 보관 설정. expired_through는 TS(mode "string")처럼 문자열로 읽어 다시 넘긴다.
SELECT days, version, expired_through::text AS expired
FROM chat_retention
WHERE id = 1
FOR SHARE

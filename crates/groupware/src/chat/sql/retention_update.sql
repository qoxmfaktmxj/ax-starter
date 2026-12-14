-- chat/service.ts:394-406 보관 설정 변경. SET 오른쪽의 days는 바꾸기 전 값이다.
UPDATE chat_retention
SET days = $1,
    version = version + 1,
    expired_through = CASE WHEN days = 30 OR $1::int = 30
                           THEN greatest(expired_through, statement_timestamp() - interval '30 days')
                           ELSE expired_through END
WHERE id = 1 AND version = $2
RETURNING days, version

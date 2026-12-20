-- exports/service.ts:160-170 출력물 파일. 면제 기한은 DB 시각과 비교한다.
SELECT object_key, content_type, size,
       (state = 'AVAILABLE' AND (waiver_expires_at IS NULL OR waiver_expires_at > now())) AS "available!"
FROM file_objects
WHERE id = $1
LIMIT 1

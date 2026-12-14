-- files/service.ts:157-170 읽은 행 버전일 때만 삭제 대기로 바꾼다.
UPDATE file_objects
SET state = 'DELETE_PENDING', deleted_at = now(), row_version = $2 + 1
WHERE id = $1 AND row_version = $2
RETURNING id

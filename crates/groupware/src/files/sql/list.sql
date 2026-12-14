-- files/service.ts:100-117 listEmployeeFiles. TS처럼 정렬하지 않는다. 시각은 JS toISOString 형식(UTC, 밀리초 3자리).
SELECT id, original_name, size, content_type, state, scan_status,
       to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "created_at!"
FROM file_objects
WHERE owner_kind = 'EMPLOYEE' AND owner_id = $1 AND deleted_at IS NULL

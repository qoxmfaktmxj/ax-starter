-- 해당 작업의 출력물만 허용한다. 사원 첨부의 시험용 면제와 구분한다.
SELECT object_key, content_type, size
FROM file_objects
WHERE id = $1 AND owner_kind = 'EXPORT' AND owner_id = $2
  AND state = 'AVAILABLE' AND deleted_at IS NULL
  AND (scan_status = 'CLEAN'
       OR (scan_status = 'WAIVED' AND waiver_expires_at > now()
           AND waiver_by = 'system:report-renderer' AND waiver_reason = 'APP_GENERATED_REPORT'))
LIMIT 1

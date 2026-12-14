-- files/service.ts:184-205 applyFileScanResult. 검사 대기 격리 파일에만 결과를 쓴다.
UPDATE file_objects
SET state = $2, scan_status = $3, row_version = row_version + 1
WHERE id = $1 AND state = 'QUARANTINED' AND scan_status = 'NOT_SCANNED' AND deleted_at IS NULL
RETURNING id

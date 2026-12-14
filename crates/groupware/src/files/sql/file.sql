-- files/service.ts:122-126, :143-147 파일 행. 내려받기 판정(:130-134)의 면제 기한은 DB 시각과 비교한다.
SELECT id, owner_kind, owner_id, original_name, size, content_type, object_key, state, row_version,
       deleted_at IS NOT NULL AS "deleted!",
       COALESCE(scan_status = 'CLEAN'
                OR (scan_status = 'WAIVED' AND waiver_expires_at > now()), false) AS "permitted_scan!"
FROM file_objects
WHERE id = $1
LIMIT 1

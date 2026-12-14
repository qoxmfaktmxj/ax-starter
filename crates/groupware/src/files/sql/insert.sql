-- files/service.ts:56-73 첨부 행. 면제(waived)면 30일 기한을 둔다.
INSERT INTO file_objects (id, owner_kind, owner_id, original_name, size, content_type, sha256, backend_id,
                          object_key, state, scan_status, waiver_by, waiver_reason, waiver_expires_at)
VALUES ($1, 'EMPLOYEE', $2, $3, $4, $5, $6, 'fs', $7,
        CASE WHEN $8 THEN 'AVAILABLE' ELSE 'QUARANTINED' END,
        CASE WHEN $8 THEN 'WAIVED' ELSE 'NOT_SCANNED' END,
        CASE WHEN $8 THEN 'system:local-fixture-policy' END,
        CASE WHEN $8 THEN 'LOCAL_SYNTHETIC_FIXTURE' END,
        CASE WHEN $8 THEN now() + interval '30 days' END)

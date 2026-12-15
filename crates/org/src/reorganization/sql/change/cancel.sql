-- org-master/reorganization.ts:541-549. 취소.
UPDATE hr_reorganizations
SET status = 'CANCELLED', cancelled_at = $2, cancelled_by = $3, row_version = $4
WHERE id = $1

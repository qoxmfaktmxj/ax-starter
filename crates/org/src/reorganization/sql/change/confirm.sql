-- org-master/reorganization.ts:521-529. 예약 확정.
UPDATE hr_reorganizations
SET status = 'CONFIRMED', confirmed_at = $2, confirmed_by = $3, row_version = $4
WHERE id = $1

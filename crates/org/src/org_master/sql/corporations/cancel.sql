-- org-master/corporations.ts:163-166.
UPDATE hr_corporation_assignments SET cancelled_at = $2, cancelled_by = $3 WHERE id = $1

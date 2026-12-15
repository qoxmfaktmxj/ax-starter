-- org-master/reorganization.ts:482-485. 작성 중인 개편안 수정.
UPDATE hr_reorganizations
SET title = $2, effective_on = $3::text::date, reason_id = $4, row_version = $5
WHERE id = $1

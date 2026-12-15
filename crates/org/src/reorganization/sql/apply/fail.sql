-- org-master/reorganization.ts:618-625. 적용 실패.
UPDATE hr_reorganizations SET status = 'FAILED', failure = $2, row_version = $3 WHERE id = $1

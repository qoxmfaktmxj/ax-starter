-- org-master/reorganization.ts:712-719. 적용 완료.
UPDATE hr_reorganizations SET status = 'APPLIED', applied_at = $2, row_version = $3 WHERE id = $1

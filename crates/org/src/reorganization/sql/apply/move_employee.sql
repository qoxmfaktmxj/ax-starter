-- org-master/reorganization.ts:672-679. 사원 소속 변경.
UPDATE employees SET org_id = $2, row_version = row_version + 1, updated_at = $3 WHERE id = $1

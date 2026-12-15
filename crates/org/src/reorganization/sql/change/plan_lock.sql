-- org-master/reorganization.ts:446-452. 바꿀 개편안.
SELECT id, status::text AS "status!", row_version FROM hr_reorganizations WHERE id = $1 FOR UPDATE

-- org-master/reorganization.ts:490-493. 새 개편안.
INSERT INTO hr_reorganizations (title, effective_on, reason_id, created_by)
VALUES ($1, $2::text::date, $3, $4)
RETURNING id

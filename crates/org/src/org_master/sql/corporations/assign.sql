-- org-master/corporations.ts:184-193.
INSERT INTO hr_corporation_assignments (org_id, corporation_id, starts_on, reason, registered_by)
VALUES ($1, $2, $3::text::date, $4, $5)
RETURNING id

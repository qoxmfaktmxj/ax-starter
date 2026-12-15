-- org-master/service.ts:168-175.
UPDATE organizations
SET code = $2, name = $3, parent_id = $4, row_version = $5
WHERE id = $1
RETURNING id, row_version

-- org-master/corporations.ts:130-134.
UPDATE hr_corporations
SET code = $2, name = $3, business_number = $4, row_version = $5
WHERE id = $1
RETURNING id

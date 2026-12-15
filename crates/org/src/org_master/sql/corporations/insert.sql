-- org-master/corporations.ts:137-140.
INSERT INTO hr_corporations (code, name, business_number) VALUES ($1, $2, $3) RETURNING id

-- org-master/corporations.ts:100-113. 다른 법인의 같은 코드 또는 같은 사업자등록번호.
SELECT id FROM hr_corporations
WHERE ($1::uuid IS NULL OR id <> $1)
  AND (code = $2 OR ($3::text IS NOT NULL AND business_number = $3))
LIMIT 1

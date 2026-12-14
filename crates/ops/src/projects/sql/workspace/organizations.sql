-- service.ts:137-146: ORG 범위는 자기 조직만, ALL 범위는 모든 조직.
SELECT id, name
FROM organizations
WHERE ($1::uuid IS NULL OR id = $1)
ORDER BY code

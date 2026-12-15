-- org-master/corporations.ts:150-155. 취소하지 않은 마지막 배정.
SELECT id, corporation_id, starts_on::text AS "starts_on!"
FROM hr_corporation_assignments
WHERE org_id = $1 AND cancelled_at IS NULL
ORDER BY starts_on DESC
LIMIT 1

-- org-master/corporations.ts:64-77. 부서의 배정 이력(취소 포함).
SELECT id, org_id, corporation_id, starts_on::text AS "starts_on!", reason,
       cancelled_at IS NOT NULL AS "cancelled!"
FROM hr_corporation_assignments
WHERE org_id = $1
ORDER BY starts_on DESC, id ASC

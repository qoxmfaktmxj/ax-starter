-- org-master/reorganization.ts:385-406. 최근 개편안 100건과 변경 항목 수.
SELECT r.id, r.title, r.effective_on::text AS "effective_on!", r.status::text AS "status!",
    coalesce(c.total, 0)::int AS "change_count!", r.failure, r.row_version
FROM hr_reorganizations r
LEFT JOIN (
    SELECT plan_id, count(*) AS total FROM hr_reorganization_changes GROUP BY plan_id
) c ON c.plan_id = r.id
ORDER BY r.created_at DESC
LIMIT 100

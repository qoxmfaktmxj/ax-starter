-- service.ts:90-107 projectDetail 작업 목록.
SELECT t.id, t.title, e.name AS owner, t.status, t.row_version,
       coalesce((SELECT sum(te.cost) FROM project_time_entries te
                 WHERE te.task_id = t.id), 0)::text AS "actual_cost!",
       coalesce((SELECT sum(te.minutes) FROM project_time_entries te
                 WHERE te.task_id = t.id), 0)::bigint AS "minutes!"
FROM project_tasks t
JOIN employees e ON e.id = t.owner_id
WHERE t.project_id = $1
ORDER BY t.created_at, t.id

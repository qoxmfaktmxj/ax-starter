-- service.ts:62-89 projectSummary. $2가 있으면 그 프로젝트 하나, $3이 NULL이면 LIMIT 없음.
SELECT p.id, p.title, e.name AS owner, p.budget::text AS "budget!",
       coalesce((SELECT sum(te.cost) FROM project_time_entries te
                 JOIN project_tasks t ON te.task_id = t.id
                 WHERE t.project_id = p.id), 0)::text AS "actual_cost!",
       coalesce((SELECT sum(te.minutes) FROM project_time_entries te
                 JOIN project_tasks t ON te.task_id = t.id
                 WHERE t.project_id = p.id), 0)::bigint AS "minutes!",
       (SELECT count(*) FROM project_tasks t WHERE t.project_id = p.id) AS "tasks!",
       (SELECT count(*) FROM project_tasks t
        WHERE t.project_id = p.id AND t.status = 'DONE') AS "completed!"
FROM projects p
JOIN employees e ON e.id = p.owner_id
WHERE p.org_id = $1 AND ($2::uuid IS NULL OR p.id = $2)
ORDER BY p.created_at DESC, p.id DESC
LIMIT $3 OFFSET $4

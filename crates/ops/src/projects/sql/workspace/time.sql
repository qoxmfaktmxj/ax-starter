-- service.ts:108-124 projectDetail 투입시간(최근 100건).
SELECT te.id, te.date::text AS "date!", te.task_id, e.name AS employee, te.minutes,
       te.hourly_rate::text AS "hourly_rate!", te.cost::text AS "cost!"
FROM project_time_entries te
JOIN project_tasks t ON t.id = te.task_id
JOIN employees e ON e.id = te.employee_id
WHERE t.project_id = $1
ORDER BY te.date DESC, te.id DESC
LIMIT 100

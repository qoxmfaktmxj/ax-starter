-- service.ts:244-252 조직의 작업을 FOR UPDATE OF project_tasks로 잠근다.
SELECT t.id, t.status, t.row_version
FROM project_tasks t
JOIN projects p ON p.id = t.project_id
WHERE p.org_id = $1 AND t.id = $2
FOR UPDATE OF t

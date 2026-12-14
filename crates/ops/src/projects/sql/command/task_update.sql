-- service.ts:262-266 작업 상태와 행 버전.
UPDATE project_tasks SET status = $2, row_version = $3 WHERE id = $1

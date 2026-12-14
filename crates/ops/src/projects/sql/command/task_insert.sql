-- service.ts:233-242 작업 등록. 상태 TODO와 행 버전 1은 열 기본값이다.
INSERT INTO project_tasks (project_id, title, owner_id, created_by)
VALUES ($1, $2, $3, $4)
RETURNING id

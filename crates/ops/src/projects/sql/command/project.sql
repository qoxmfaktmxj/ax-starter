-- service.ts:225-231 조직의 프로젝트.
SELECT id FROM projects WHERE org_id = $1 AND id = $2

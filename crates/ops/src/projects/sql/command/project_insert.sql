-- service.ts:212-222 프로젝트 등록. 금액은 TS처럼 문자열을 numeric으로 넘긴다.
INSERT INTO projects (org_id, title, owner_id, budget, created_by)
VALUES ($1, $2, $3, $4::text::numeric, $5)
RETURNING id

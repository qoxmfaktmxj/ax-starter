-- recruiting/service.ts:190-198 지원자 등록. 같은 공고에 이메일이 겹치면 행이 없다.
INSERT INTO "recruitment_candidates" ("posting_id", "name", "email")
VALUES ($1, $2, $3)
ON CONFLICT DO NOTHING
RETURNING "id"

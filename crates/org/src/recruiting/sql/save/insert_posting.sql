-- recruiting/service.ts:148-157 채용공고 등록. 코드가 겹치면 행이 없다.
INSERT INTO "recruitment_postings" ("code", "title", "position", "org_id")
VALUES ($1, $2, $3, $4)
ON CONFLICT DO NOTHING
RETURNING "id"

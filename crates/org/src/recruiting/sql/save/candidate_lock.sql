-- recruiting/service.ts:210-214 지원자 잠금.
SELECT "id", "posting_id", "name", "email", "stage"::text AS "stage!", "interview_at", "row_version"
FROM "recruitment_candidates" WHERE "id" = $1 FOR UPDATE

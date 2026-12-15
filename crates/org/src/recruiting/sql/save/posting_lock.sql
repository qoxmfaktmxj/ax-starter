-- recruiting/service.ts:170-174 마감, 지원자 등록 전 공고 잠금.
SELECT "id", "is_open", "row_version" FROM "recruitment_postings" WHERE "id" = $1 FOR UPDATE

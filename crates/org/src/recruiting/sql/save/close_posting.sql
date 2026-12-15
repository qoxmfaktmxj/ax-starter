-- recruiting/service.ts:184-187 접수 마감.
UPDATE "recruitment_postings" SET "is_open" = false, "row_version" = $2 WHERE "id" = $1

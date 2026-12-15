-- recruiting/service.ts:294-297 입사 처리할 지원자의 공고(잠금 없음).
SELECT "org_id", "position" FROM "recruitment_postings" WHERE "id" = $1

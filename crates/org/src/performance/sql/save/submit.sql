-- performance/service.ts:412-423 결과 제출.
UPDATE "performance_reviews" SET "result" = $2, "submitted_at" = $3, "row_version" = $4 WHERE "id" = $1

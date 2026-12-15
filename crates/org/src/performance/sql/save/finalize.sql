-- performance/service.ts:412-423 결과 확정.
UPDATE "performance_reviews" SET "finalized_at" = $2, "row_version" = $3 WHERE "id" = $1

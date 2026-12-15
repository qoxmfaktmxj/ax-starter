-- performance/service.ts:341-350 평가자 다시 배정.
UPDATE "performance_reviews" SET "evaluator_id" = $2, "snapshot" = $3, "row_version" = $4 WHERE "id" = $1

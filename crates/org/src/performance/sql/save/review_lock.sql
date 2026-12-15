-- performance/service.ts:370-374 제출, 확정할 평가 잠금.
SELECT "id", "org_id", "evaluator_id", "snapshot", "result",
       "submitted_at" IS NOT NULL AS "submitted!", "finalized_at" IS NOT NULL AS "finalized!", "row_version"
FROM "performance_reviews" WHERE "id" = $1 FOR UPDATE

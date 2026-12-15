-- performance/service.ts:109-121 내가 평가자인 평가.
SELECT "id", "cycle_id", "row_version", "snapshot", "result",
       "submitted_at" IS NOT NULL AS "submitted!", "finalized_at" IS NOT NULL AS "finalized!"
FROM "performance_reviews"
WHERE "evaluator_id" = $1 AND "org_id" = $2
ORDER BY "submitted_at" DESC, "id" ASC

-- performance/service.ts:122-133 확정된 내 평가 결과.
SELECT "id", "cycle_id", "row_version", "snapshot", "result",
       "submitted_at" IS NOT NULL AS "submitted!", "finalized_at" IS NOT NULL AS "finalized!"
FROM "performance_reviews"
WHERE "employee_id" = $1 AND "finalized_at" IS NOT NULL
ORDER BY "finalized_at" DESC, "id" ASC

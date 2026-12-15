-- performance/service.ts:96-108 고른 기간의 평가(ORG 범위면 내 조직만).
SELECT "id", "cycle_id", "row_version", "snapshot", "result",
       "submitted_at" IS NOT NULL AS "submitted!", "finalized_at" IS NOT NULL AS "finalized!"
FROM "performance_reviews"
WHERE "cycle_id" = $1 AND ($2::uuid IS NULL OR "org_id" = $2)
ORDER BY "id" ASC

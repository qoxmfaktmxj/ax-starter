-- performance/service.ts:134-139 평가자가 배정된 기간.
SELECT DISTINCT "cycle_id" FROM "performance_reviews" WHERE ($1::uuid IS NULL OR "org_id" = $1)

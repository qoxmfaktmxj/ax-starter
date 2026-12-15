-- performance/service.ts:245-249 평가자가 배정된 기간인지.
SELECT EXISTS (SELECT 1 FROM "performance_reviews" WHERE "cycle_id" = $1) AS "reviewed!"

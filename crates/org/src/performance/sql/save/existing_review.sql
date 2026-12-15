-- performance/service.ts:313-322 대상 사원의 기존 배정 잠금.
SELECT "id", "row_version", "submitted_at" IS NOT NULL AS "submitted!"
FROM "performance_reviews" WHERE "cycle_id" = $1 AND "employee_id" = $2 FOR UPDATE

-- performance/service.ts:352-361 평가 배정.
INSERT INTO "performance_reviews" ("cycle_id", "org_id", "employee_id", "evaluator_id", "snapshot")
VALUES ($1, $2, $3, $4, $5)
RETURNING "id"

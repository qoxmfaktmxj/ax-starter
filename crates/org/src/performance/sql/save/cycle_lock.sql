-- performance/service.ts:234-238 수정할 평가 기간 잠금.
SELECT "id", "row_version" FROM "performance_cycles" WHERE "id" = $1 AND "org_id" = $2 FOR UPDATE

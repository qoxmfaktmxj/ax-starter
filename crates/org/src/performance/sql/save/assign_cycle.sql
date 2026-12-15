-- performance/service.ts:267-271 배정할 평가 기간 잠금.
SELECT "id", "org_id", "title", "begins_on"::text AS "begins_on!", "ends_on"::text AS "ends_on!", "criteria"
FROM "performance_cycles" WHERE "id" = $1 FOR UPDATE

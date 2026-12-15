-- performance/service.ts:89-95 평가 기간. 날짜는 TS처럼 문자열이다.
SELECT "id", "org_id", "title", "begins_on"::text AS "begins_on!", "ends_on"::text AS "ends_on!",
       "criteria", "row_version"
FROM "performance_cycles"
WHERE ($1::uuid IS NULL OR "org_id" = $1)
ORDER BY "begins_on" DESC, "title" ASC

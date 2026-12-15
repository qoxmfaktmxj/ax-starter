-- performance/service.ts:255-258 평가 기간 수정.
UPDATE "performance_cycles"
SET "org_id" = $2, "title" = $3, "begins_on" = $4::text::date, "ends_on" = $5::text::date,
    "criteria" = $6, "row_version" = $7
WHERE "id" = $1

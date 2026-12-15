-- personnel/service.ts:274-279. 바꿀 기록.
SELECT "id", "kind"::text AS "kind!", "status"::text AS "status!", "row_version"
FROM "personnel_records"
WHERE "id" = $1
FOR UPDATE

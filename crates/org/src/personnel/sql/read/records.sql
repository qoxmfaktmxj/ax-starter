-- personnel/service.ts:149-176. $3이 참이면(본인 보기) 승인한 기록만. 승인 시각은 JS Date처럼 밀리초다.
SELECT "id", "kind"::text AS "kind!", "details", "source", "status"::text AS "status!", "row_version",
       floor(extract(epoch FROM "approved_at") * 1000)::int8 AS "approved_ms"
FROM "personnel_records"
WHERE "employee_id" = $1 AND "kind" = $2::text::"personnel_record_kind"
  AND (NOT $3::bool OR "status" = 'APPROVED')
ORDER BY "created_at" DESC, "id" DESC
LIMIT $4 OFFSET $5

-- personnel/service.ts:290-313. NULL인 값은 그 동작이 바꾸지 않는 열이다(수정은 details, source, 승인은
-- status, approved_by, approved_at, 폐기는 status).
UPDATE "personnel_records"
SET "details" = COALESCE($2, "details"),
    "source" = COALESCE($3, "source"),
    "status" = COALESCE($4::text::"personnel_record_status", "status"),
    "approved_by" = COALESCE($5, "approved_by"),
    "approved_at" = COALESCE($6, "approved_at"),
    "row_version" = $7,
    "updated_at" = $8
WHERE "id" = $1

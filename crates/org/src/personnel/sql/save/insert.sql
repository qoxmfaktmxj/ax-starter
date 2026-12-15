-- personnel/service.ts:261-272. 상태는 기본값 DRAFT다.
INSERT INTO "personnel_records" ("employee_id", "kind", "details", "source", "created_by")
VALUES ($1, $2::text::"personnel_record_kind", $3, $4, $5)
RETURNING "id"

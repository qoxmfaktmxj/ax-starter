-- employees/service.ts:389-396 수정. NULL인 값은 요청에 없는 키다(기존 사원의 월급은 바꾸지 않는다).
UPDATE "employees"
SET "name" = COALESCE($2, "name"),
    "position" = COALESCE($3, "position"),
    "hire_date" = COALESCE($4::text::date, "hire_date"),
    "status" = COALESCE($5, "status"),
    "email" = COALESCE($6, "email"),
    "row_version" = $7,
    "updated_at" = $8
WHERE "id" = $1

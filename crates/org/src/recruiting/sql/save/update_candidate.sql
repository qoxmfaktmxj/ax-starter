-- recruiting/service.ts:319-322 지원자 단계 변경. NULL 인자는 그 열을 그대로 둔다.
UPDATE "recruitment_candidates"
SET "row_version" = $2,
    "stage" = $3::text::"recruitment_stage",
    "interview_at" = coalesce($4, "interview_at"),
    "employee_id" = coalesce($5, "employee_id"),
    "hire_date" = coalesce($6::text::date, "hire_date")
WHERE "id" = $1

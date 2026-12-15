-- hr-register/service.ts:66-82 historyQuery. 발령 이력(시행일, 적용 시각, id 내림차순).
SELECT "id", "effective_date", "reason", "before_assignment", "after_assignment"
FROM "hr_appointments"
WHERE "employee_id" = $1
ORDER BY "effective_date" DESC, "applied_at" DESC, "id" DESC
LIMIT $2 OFFSET $3

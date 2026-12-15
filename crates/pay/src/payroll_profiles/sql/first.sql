-- payroll-profiles/basis.ts:63-68 귀속기간 시작일에 효력이 있는 ACTIVE 기본급.
SELECT "id", "row_version", "monthly_salary", "effective_from", "org_id"
FROM "payroll_profiles"
WHERE "employee_id" = $1 AND "status" = 'ACTIVE' AND "effective_from" <= $2
ORDER BY "effective_from" DESC
LIMIT 1

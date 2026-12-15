-- payroll-profiles/basis.ts:71-81 귀속기간 안(시작일 다음날부터 종료일까지)에 효력이 시작하는 ACTIVE 기본급.
SELECT "id", "row_version", "monthly_salary", "effective_from", "org_id"
FROM "payroll_profiles"
WHERE "employee_id" = $1 AND "status" = 'ACTIVE' AND "effective_from" > $2 AND "effective_from" <= $3
ORDER BY "effective_from" ASC

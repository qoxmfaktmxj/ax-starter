-- payroll-profiles/basis.ts:31-40 사원 등록 기본급(BASELINE).
INSERT INTO "payroll_profiles"
  ("employee_id", "org_id", "created_by", "monthly_salary", "effective_from", "source", "evidence_ref", "reason")
VALUES ($1, $2, $3, $4, $5, 'BASELINE', 'employee.registration', '사원 등록 시 확인한 기본급')

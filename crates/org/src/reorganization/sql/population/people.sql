-- org-master/reorganization.ts:151-169. 삭제하지 않은 사원. 퇴직일 없는 퇴직 상태는 뺀다.
SELECT id::text AS "id!", employee_no, name, org_id::text AS "org_id!", hire_date::text AS "hire_date!",
    retired_on::text AS retired_on
FROM employees
WHERE deleted_at IS NULL AND (retired_on IS NOT NULL OR status <> 'RETIRED')

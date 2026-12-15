-- org-master/reorganization.ts:577-597. 이동할 사원마다 가장 최근 발령의 효력일과 직급.
SELECT DISTINCT ON (employee_id) employee_id::text AS "employee_id!", effective_date::text AS "effective_date!",
    after_assignment ->> 'grade' AS grade
FROM hr_appointments
WHERE employee_id = ANY($1)
ORDER BY employee_id, effective_date DESC, applied_at DESC, id DESC

-- org-master/reorganization.ts:212-224. 기준일 뒤 첫 발령의 이전 소속(사원마다 하나).
SELECT DISTINCT ON (employee_id) employee_id::text AS "employee_id!", before_assignment ->> 'orgId' AS org_id
FROM hr_appointments
WHERE effective_date > $1::text::date
ORDER BY employee_id, effective_date ASC, applied_at ASC, id ASC

-- organization/service.ts:79-93. 본인 사원과 소속 조직(삭제되지 않은 사원, 계정의 조직과 같은 조직).
SELECT e.id, e.employee_no, e.name, e.org_id, e.status,
       o.code AS org_code, o.name AS org_name, o.parent_id AS org_parent_id,
       o.manager_employee_id
FROM employees e
JOIN organizations o ON e.org_id = o.id
WHERE e.id = $1 AND e.org_id = $2 AND e.deleted_at IS NULL

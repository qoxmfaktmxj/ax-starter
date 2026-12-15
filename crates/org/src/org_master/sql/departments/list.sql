-- org-master/service.ts:43-69 listDepartments. 폐지하지 않은 부서와 재직, 휴직 직속 인원.
SELECT o.id, o.code, o.name, o.parent_id, o.row_version, count(e.id) AS "direct_employee_count!"
FROM organizations o
LEFT JOIN employees e
  ON e.org_id = o.id AND e.deleted_at IS NULL AND e.status IN ('ACTIVE', 'LEAVE')
WHERE o.closed_on IS NULL
GROUP BY o.id
ORDER BY o.code ASC

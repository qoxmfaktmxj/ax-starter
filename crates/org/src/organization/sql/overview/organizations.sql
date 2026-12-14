-- organization/service.ts:149-156.
SELECT id, code, name, parent_id, manager_employee_id, row_version
FROM organizations
ORDER BY code ASC

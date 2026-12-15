-- org-master/reorganization.ts:700-710. 이름 변경, 상위 부서 이동, 폐지. 행 버전은 언제나 올린다.
UPDATE organizations
SET name = CASE WHEN $2::text = 'RENAME' THEN $3::text ELSE name END,
    parent_id = CASE WHEN $2::text = 'MOVE' THEN $4::uuid ELSE parent_id END,
    closed_on = CASE WHEN $2::text = 'CLOSE' THEN $5::text::date ELSE closed_on END,
    manager_employee_id = CASE WHEN $2::text = 'CLOSE' THEN NULL ELSE manager_employee_id END,
    row_version = row_version + 1
WHERE id = $1

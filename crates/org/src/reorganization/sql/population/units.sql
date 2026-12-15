-- org-master/reorganization.ts:141-150. 전체 부서(폐지 포함). ID는 TS처럼 소문자 문자열로 비교한다.
SELECT id::text AS "id!", code, name, parent_id::text AS parent_id, closed_on::text AS closed_on,
    manager_employee_id::text AS manager_id
FROM organizations

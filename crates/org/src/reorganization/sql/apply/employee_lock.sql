-- org-master/reorganization.ts:645-652. 이동할 사원의 현재 소속과 직위.
SELECT org_id::text AS "org_id!", position FROM employees WHERE id = $1 FOR UPDATE

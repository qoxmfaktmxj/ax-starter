-- org-master/reorganization.ts:170-172. 계정에 연결된 사원과 부서.
SELECT employee_id::text AS employee_id, org_id::text AS org_id FROM app_users

-- hr-register/service.ts:231-247. 사원에 연결된 계정이나 사원이 책임자인 조직이 있는지.
SELECT EXISTS (SELECT 1 FROM "app_users" WHERE "employee_id" = $1)
    OR EXISTS (SELECT 1 FROM "organizations" WHERE "manager_employee_id" = $1) AS "linked!"

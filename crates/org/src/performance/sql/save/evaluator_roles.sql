-- performance/service.ts:295-304 평가자의 활성 계정 역할.
SELECT "role_code" FROM "app_users" WHERE "employee_id" = $1 AND "org_id" = $2 AND "active" = 1

-- organization/service.ts:210-220. 같은 로그인 제공자의 다른 계정에 연결된 사원.
SELECT id FROM app_users WHERE issuer = $1 AND employee_id = $2 AND id <> $3 LIMIT 1

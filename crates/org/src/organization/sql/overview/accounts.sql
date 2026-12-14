-- organization/service.ts:135-148. $1은 비밀번호 계정 issuer(TS PASSWORD_ISSUER).
SELECT id, subject,
       CASE WHEN issuer = $1 THEN 'password' ELSE 'oidc' END AS "provider!",
       org_id, employee_id, active = 1 AS "active!", row_version
FROM app_users
ORDER BY subject ASC, issuer ASC

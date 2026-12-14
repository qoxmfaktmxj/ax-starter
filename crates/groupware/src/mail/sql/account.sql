-- mail/account.ts:34-37 mailAccount: 요청 계정의 현재 상태(잠그지 않는다).
SELECT active, authz_version, role_code, issuer, subject
FROM app_users
WHERE id = $1

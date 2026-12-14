-- home/service.ts:24-30 getHomeMode. 요청 시점 권한 버전의 활성 계정만 읽는다(currentAccount, :9-17).
SELECT home_mode::text AS "mode!"
FROM app_users
WHERE id = $1 AND active = 1 AND authz_version = $2

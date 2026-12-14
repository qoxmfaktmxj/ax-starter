-- home/service.ts:32-43 setHomeMode. 같은 조건의 단일 UPDATE이고 0행이면 호출 측이 403으로 바꾼다.
UPDATE app_users
SET home_mode = $3::text::home_mode
WHERE id = $1 AND active = 1 AND authz_version = $2
RETURNING home_mode::text AS "mode!"

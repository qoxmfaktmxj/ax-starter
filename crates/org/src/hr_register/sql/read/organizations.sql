-- hr-register/service.ts:107-115. 폐지하지 않은 조직(코드 순).
SELECT "id", "code", "name"
FROM "organizations"
WHERE "closed_on" IS NULL
ORDER BY "code"

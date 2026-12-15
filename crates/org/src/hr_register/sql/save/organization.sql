-- hr-register/service.ts:223-229. 발령 조직(폐지하지 않은 조직).
SELECT "id", "name"
FROM "organizations"
WHERE "id" = $1 AND "closed_on" IS NULL

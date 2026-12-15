-- employees/service.ts:308-315 등록 조직 확인.
SELECT "id" FROM "organizations" WHERE "id" = $1 LIMIT 1

-- performance/service.ts:82-88 관리 조직(ORG 범위면 내 조직만).
SELECT "id", "name" FROM "organizations" WHERE ($1::uuid IS NULL OR "id" = $1) ORDER BY "name" ASC

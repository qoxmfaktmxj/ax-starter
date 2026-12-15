-- hr-register/service.ts:103-106. 인사 기준 전체(구분 enum 순서, 코드 순).
SELECT "id", "kind"::text AS "kind!", "code", "name"
FROM "hr_basis"
ORDER BY "kind", "code"

-- hr-register/service.ts:250-259. 발령 사유, 직급, 직책 기준.
SELECT "id", "kind"::text AS "kind!", "name"
FROM "hr_basis"
WHERE "id" = ANY($1)

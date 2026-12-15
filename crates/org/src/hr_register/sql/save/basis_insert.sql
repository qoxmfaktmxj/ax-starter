-- hr-register/service.ts:356-364. 충돌(같은 구분의 코드)이면 행이 없다.
INSERT INTO "hr_basis" ("kind", "code", "name")
VALUES ($1::text::"hr_basis_kind", $2, $3)
ON CONFLICT DO NOTHING
RETURNING "id"

-- recruiting/service.ts:66-85 채용공고 목록(조직 이름).
SELECT p."id", p."code", p."title", p."position", o."name" AS "org_name", p."is_open", p."row_version"
FROM "recruitment_postings" p
JOIN "organizations" o ON o."id" = p."org_id"
ORDER BY p."is_open" DESC, p."created_at" DESC, p."code" ASC

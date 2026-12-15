-- recruiting/service.ts:99-124 공고의 지원자 한 쪽(다음 쪽 여부를 위해 하나 더). 면접 시각은 JS Date처럼 밀리초다.
SELECT c."id", c."name", c."email", c."stage"::text AS "stage!", c."employee_id",
       e."employee_no" AS "employee_no?",
       floor(extract(epoch FROM c."interview_at") * 1000)::int8 AS "interview_ms",
       c."hire_date"::text AS "hire_date", c."row_version"
FROM "recruitment_candidates" c
LEFT JOIN "employees" e ON e."id" = c."employee_id"
WHERE c."posting_id" = $1
ORDER BY c."created_at" DESC, c."id" DESC
LIMIT $2 OFFSET $3

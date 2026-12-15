-- recruiting/service.ts:269-288 이메일이 같은 원장 사원이나 입사 처리한 지원자.
SELECT EXISTS (
         SELECT 1 FROM "employees" WHERE lower(trim("email")) = $1 AND "deleted_at" IS NULL
       )
       OR EXISTS (
         SELECT 1 FROM "recruitment_candidates" WHERE "email" = $1 AND "stage" = 'HIRED'
       ) AS "duplicate!"

-- exports/service.ts:146-157 출력 대상 중 지금 행 범위(scopeSql)에서 보이는 삭제되지 않은 사원 수.
-- 대상 id는 TS inArray처럼 문자열을 uuid로 바꿔 비교한다.
SELECT count(*)::int AS "count!"
FROM employees
WHERE id = ANY($1::text[]::uuid[])
  AND deleted_at IS NULL
  AND ($2::uuid IS NULL OR org_id = $2)
  AND ($3::uuid IS NULL OR id = $3)

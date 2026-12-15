-- org-master/reorganization.ts:98-137 loadPlans. 조건은 호출마다 다르다(id, 상태, 효력일 범위). 없는 조건은 null이다.
SELECT id, title, effective_on::text AS "effective_on!", status::text AS "status!", reason_id, row_version,
    failure, confirmed_by
FROM hr_reorganizations
WHERE ($1::uuid IS NULL OR id = $1)
    AND ($2::text IS NULL OR status::text = $2)
    AND ($3::text IS NULL OR effective_on > $3::text::date)
    AND ($4::text IS NULL OR effective_on <= $4::text::date)
ORDER BY effective_on ASC, confirmed_at ASC, created_at ASC

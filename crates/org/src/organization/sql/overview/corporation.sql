-- organization/service.ts:97-115. 업무 시간대 오늘 적용 중인 법인 배정(시작일이 가장 늦은 유효 배정).
-- 시간대는 TS businessTimeZone처럼 바인드 파라미터로 받는다.
SELECT c.code, c.name
FROM hr_corporation_assignments a
JOIN hr_corporations c ON c.id = a.corporation_id
WHERE a.org_id = $1
  AND a.cancelled_at IS NULL
  AND a.starts_on <= (now() AT TIME ZONE $2::text)::date
ORDER BY a.starts_on DESC
LIMIT 1

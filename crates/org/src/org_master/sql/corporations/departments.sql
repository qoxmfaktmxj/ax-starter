-- org-master/corporations.ts:35-63. 기준일($1)에 적용 중인 법인과 마지막 예약 배정.
SELECT o.id, o.code, o.name,
       effective.corporation_id AS "corporation_id?", last_scheduled.id AS "latest_id?"
FROM organizations o
LEFT JOIN (
  SELECT DISTINCT ON (org_id) org_id, corporation_id
  FROM hr_corporation_assignments
  WHERE cancelled_at IS NULL AND starts_on <= $1::text::date
  ORDER BY org_id, starts_on DESC
) effective ON effective.org_id = o.id
LEFT JOIN (
  SELECT DISTINCT ON (org_id) org_id, id
  FROM hr_corporation_assignments
  WHERE cancelled_at IS NULL
  ORDER BY org_id, starts_on DESC
) last_scheduled ON last_scheduled.org_id = o.id
ORDER BY o.code ASC

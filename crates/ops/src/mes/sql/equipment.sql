-- 연결한 설비의 지금 상태와 기간 안에 보고한 수량. 수량에 곱한 표준 시간으로 성능을 구한다.
SELECT
  q.id,
  q.code,
  q.name,
  l.work_center_id,
  coalesce(now.state, 'IDLE') AS "state!",
  now.at AS "since?: MesTime",
  now.order_code AS "order_code?",
  now.operation AS "operation?",
  now.reason AS "reason?",
  trim_scale(coalesce(made.good, 0))::text AS "good!",
  trim_scale(coalesce(made.scrap, 0))::text AS "scrap!",
  coalesce(made.standard, 0)::float8 AS "standard!",
  (made.good / nullif(made.good + made.scrap, 0))::float8 AS "quality?"
FROM mes_equipment l
JOIN maintenance_equipment q ON q.id = l.equipment_id
LEFT JOIN LATERAL (
  SELECT p.state, e.at, w.code AS order_code, c.name AS operation, r.name AS reason
  FROM mes_operations p
  JOIN manufacturing_job_cards c ON c.id = p.job_card_id
  JOIN manufacturing_orders w ON w.id = p.order_id
  CROSS JOIN LATERAL (
    SELECT m.at, m.reason_id
    FROM mes_events m
    WHERE m.operation_id = p.job_card_id AND m.kind IN ('START', 'STOP', 'RESUME', 'COMPLETE')
    ORDER BY m.at DESC, m.sequence DESC
    LIMIT 1
  ) e
  LEFT JOIN mes_reasons r ON r.id = e.reason_id
  WHERE p.equipment_id = q.id AND p.state IN ('RUNNING', 'STOPPED')
  ORDER BY p.state, e.at DESC
  LIMIT 1
) now ON true
LEFT JOIN LATERAL (
  SELECT sum(e.good) AS good, sum(e.scrap) AS scrap, sum(p.cycle_seconds * (e.good + e.scrap)) AS standard
  FROM mes_live_events e
  JOIN mes_operations p ON p.job_card_id = e.operation_id
  WHERE e.equipment_id = q.id AND e.kind = 'REPORT'
    AND e.at >= $2::date::timestamp AT TIME ZONE $4 AND e.at < ($3::date + 1)::timestamp AT TIME ZONE $4
) made ON true
WHERE q.org_id = $1
ORDER BY q.code

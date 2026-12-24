-- 작업지시들의 공정. 투입 수량은 첫 공정이 지시 수량, 그다음은 끝난 앞 공정의 양품이다.
SELECT
  p.order_id,
  p.job_card_id AS id,
  c.ordinal,
  c.name,
  c.work_center_id,
  p.state,
  p.equipment_id,
  p.setup_minutes,
  trim_scale(p.cycle_seconds)::text AS "cycle_seconds!",
  p.instruction,
  trim_scale(r.good)::text AS "good!",
  trim_scale(r.scrap)::text AS "scrap!",
  trim_scale(
    CASE
      WHEN c.ordinal = 1 THEN w.quantity
      WHEN lag(p.state) OVER line = 'DONE' THEN lag(r.good) OVER line
    END
  )::text AS input,
  l.at AS "since?: MesTime",
  s.name AS "reason?",
  c.started_at AS "started_at?: MesTime",
  c.completed_at AS "completed_at?: MesTime"
FROM mes_operations p
JOIN manufacturing_job_cards c ON c.id = p.job_card_id
JOIN manufacturing_orders w ON w.id = p.order_id
CROSS JOIN LATERAL (
  SELECT coalesce(sum(e.good), 0) AS good, coalesce(sum(e.scrap), 0) AS scrap
  FROM mes_live_events e
  WHERE e.operation_id = p.job_card_id
) r
LEFT JOIN LATERAL (
  SELECT e.at, e.reason_id
  FROM mes_events e
  WHERE e.operation_id = p.job_card_id AND e.kind IN ('START', 'STOP', 'RESUME', 'COMPLETE')
  ORDER BY e.at DESC, e.sequence DESC
  LIMIT 1
) l ON true
LEFT JOIN mes_reasons s ON s.id = l.reason_id
WHERE p.order_id = ANY($1)
WINDOW line AS (PARTITION BY p.order_id ORDER BY c.ordinal)
ORDER BY p.order_id, c.ordinal

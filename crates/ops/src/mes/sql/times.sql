-- 설비별 가동/계획 시간과 정지 사유별 시간. 구간은 multirange로 합치고 뺀다.
WITH span AS (
  SELECT tstzmultirange(tstzrange(
    $2::date::timestamp AT TIME ZONE $5,
    greatest($2::date::timestamp AT TIME ZONE $5, least(($3::date + 1)::timestamp AT TIME ZONE $5, $4::timestamptz))
  )) AS r
),
shifts AS (
  -- 전날 시작해 자정을 넘긴 근무조까지 하루씩 편다. 휴일은 빼고 대체 근무일은 넣는다.
  SELECT
    (d.day + s.starts_at) AT TIME ZONE $5 AS starts,
    (d.day + s.ends_at + (s.ends_at <= s.starts_at)::int * interval '1 day') AT TIME ZONE $5 AS ends,
    (d.day + s.break_starts_at + (s.break_starts_at < s.starts_at)::int * interval '1 day') AT TIME ZONE $5 AS pauses,
    (d.day + s.break_ends_at + (s.break_ends_at <= s.starts_at)::int * interval '1 day') AT TIME ZONE $5 AS resumes
  FROM mes_shifts s
  CROSS JOIN LATERAL (
    SELECT $2::date - 1 + n AS day FROM generate_series(0, $3::date - $2::date + 1) n
  ) d
  LEFT JOIN work_calendar_days k ON k.org_id = s.org_id AND k.date = d.day
  WHERE s.org_id = $1 AND s.active
    AND coalesce(k.kind = 'WORKDAY', extract(isodow FROM d.day)::int = ANY(s.weekdays))
),
windows AS (
  -- 사용 중인 근무조가 하나도 없으면 NULL이다. 휴일뿐인 기간은 빈 구간이다.
  SELECT CASE WHEN EXISTS (SELECT 1 FROM mes_shifts WHERE org_id = $1 AND active) THEN
    coalesce(range_agg(
      tstzmultirange(tstzrange(starts, ends))
      - CASE WHEN pauses IS NULL THEN '{}' ELSE tstzmultirange(tstzrange(pauses, resumes)) END
    ), '{}')
  END AS r
  FROM shifts
),
marks AS (
  -- 시작, 정지, 재개, 완료는 같은 작업의 다음 기록까지 이어진다.
  SELECT e.equipment_id, e.kind, e.reason_id, tstzrange(e.at, greatest(e.at,
    lead(e.at, 1, $4) OVER (PARTITION BY e.operation_id ORDER BY e.at, e.sequence))) AS r
  FROM mes_events e
  JOIN manufacturing_job_cards c ON c.id = e.operation_id
  JOIN manufacturing_orders w ON w.id = c.order_id
  WHERE w.org_id = $1 AND e.kind IN ('START', 'STOP', 'RESUME', 'COMPLETE')
    AND (c.completed_at IS NULL OR c.completed_at >= $2::date::timestamp AT TIME ZONE $5)
),
machines AS (
  SELECT
    m.equipment_id,
    coalesce(range_agg(m.r) FILTER (WHERE m.kind IN ('START', 'RESUME')), '{}') * span.r AS runs,
    coalesce(range_agg(m.r) FILTER (WHERE m.kind = 'STOP' AND x.loss = 'PLANNED'), '{}') AS pauses
  FROM marks m
  LEFT JOIN mes_reasons x ON x.id = m.reason_id
  CROSS JOIN span
  GROUP BY m.equipment_id, span.r
),
stops AS (
  -- 근무 시간 안에서 다른 작업도 돌지 않은 시간만 센다. 근무조가 없으면 자르지 않는다.
  SELECT
    m.reason_id,
    count(*) AS count,
    range_agg(m.r) * span.r * coalesce(windows.r, span.r) - machines.runs AS r
  FROM marks m
  JOIN machines ON machines.equipment_id IS NOT DISTINCT FROM m.equipment_id
  CROSS JOIN span
  CROSS JOIN windows
  WHERE m.kind = 'STOP' AND m.r && span.r
  GROUP BY m.equipment_id, m.reason_id, span.r, windows.r, machines.runs
)
SELECT
  coalesce((
    SELECT jsonb_agg(jsonb_build_object(
      'id', l.equipment_id,
      'run', (SELECT coalesce(extract(epoch FROM sum(upper(x) - lower(x))), 0)::bigint FROM unnest(m.runs) x),
      'planned', CASE WHEN windows.r IS NOT NULL THEN (
        SELECT coalesce(extract(epoch FROM sum(upper(x) - lower(x))), 0)::bigint
        FROM unnest(windows.r * span.r - coalesce(m.pauses, '{}') + coalesce(m.runs, '{}')) x
      ) END
    ))
    FROM mes_equipment l
    JOIN maintenance_equipment q ON q.id = l.equipment_id AND q.org_id = $1
    LEFT JOIN machines m ON m.equipment_id = l.equipment_id
    CROSS JOIN span
    CROSS JOIN windows
  ), '[]') AS "machines!: Json<Vec<Machine>>",
  coalesce((
    SELECT jsonb_agg(to_jsonb(t) ORDER BY t.seconds DESC, t.name)
    FROM (
      SELECT x.id, x.name, x.loss, sum(s.count)::bigint AS count, sum((
        SELECT coalesce(extract(epoch FROM sum(upper(u) - lower(u))), 0) FROM unnest(s.r) u
      ))::bigint AS seconds
      FROM stops s
      JOIN mes_reasons x ON x.id = s.reason_id
      GROUP BY x.id
    ) t
  ), '[]') AS "stops!: Json<Vec<MesStop>>"

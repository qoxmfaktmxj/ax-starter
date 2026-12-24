-- performance.rs 시험 자료. 시각은 모두 한국 시각이다.
INSERT INTO organizations(id, code, name) VALUES ('00000000-0000-0000-0000-0000000000a0', 'MES', '효율 시험');
INSERT INTO app_users(id, issuer, subject, role_code, data_scope)
VALUES ('00000000-0000-0000-0000-0000000000a1', 'test', 'mes', 'PLATFORM_ADMIN', 'ALL');
INSERT INTO work_calendar_days(org_id, date, kind, name, saved_by) VALUES
  ('00000000-0000-0000-0000-0000000000a0', '2026-12-18', 'HOLIDAY', '창립기념일', '00000000-0000-0000-0000-0000000000a1'),
  ('00000000-0000-0000-0000-0000000000a0', '2026-12-19', 'WORKDAY', '대체 근무', '00000000-0000-0000-0000-0000000000a1');
INSERT INTO mes_shifts(org_id, code, name, starts_at, ends_at, break_starts_at, break_ends_at, weekdays, active) VALUES
  ('00000000-0000-0000-0000-0000000000a0', 'D', '주간', '08:00', '17:00', '12:00', '13:00', '{1,2,3,4,5}', true),
  ('00000000-0000-0000-0000-0000000000a0', 'N', '야간', '22:00', '06:00', '02:00', '02:30', '{1,2,3,4,5}', true),
  ('00000000-0000-0000-0000-0000000000a0', 'X', '쓰지 않는 조', '06:00', '08:00', NULL, NULL, '{1,2,3,4,5,6,7}', false);
INSERT INTO mes_reasons(id, org_id, kind, code, name, loss, active) VALUES
  ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-0000000000a0', 'STOP', 'PM', '예방 정비', 'PLANNED', true),
  ('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-0000000000a0', 'STOP', 'WAIT', '자재 대기', 'WAIT', true),
  ('00000000-0000-0000-0000-0000000000b3', '00000000-0000-0000-0000-0000000000a0', 'STOP', 'DOWN', '고장', 'BREAKDOWN', true),
  ('00000000-0000-0000-0000-0000000000b4', '00000000-0000-0000-0000-0000000000a0', 'DEFECT', 'SIZE', '치수', NULL, true);
INSERT INTO manufacturing_work_centers(id, org_id, code, name)
VALUES ('00000000-0000-0000-0000-0000000000c0', '00000000-0000-0000-0000-0000000000a0', 'WC', '가공');
INSERT INTO maintenance_equipment(id, org_id, code, name, location) VALUES
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a0', 'EQ-1', '프레스', '1동'),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a0', 'EQ-2', '절단기', '1동');
INSERT INTO mes_equipment(equipment_id, work_center_id)
SELECT id, '00000000-0000-0000-0000-0000000000c0' FROM maintenance_equipment;
INSERT INTO manufacturing_items(id, org_id, code, name, unit)
VALUES ('00000000-0000-0000-0000-0000000000d0', '00000000-0000-0000-0000-0000000000a0', 'P', '완제품', 'EA');
INSERT INTO manufacturing_warehouses(id, org_id, code, name) VALUES
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a0', 'S', '소재'),
  ('00000000-0000-0000-0000-0000000000d2', '00000000-0000-0000-0000-0000000000a0', 'T', '완제');
INSERT INTO manufacturing_boms(id, org_id, code, product_id, materials)
VALUES ('00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-0000000000a0', 'B',
  '00000000-0000-0000-0000-0000000000d0', '[]');
INSERT INTO manufacturing_routings(id, org_id, code, bom_id, operations)
VALUES ('00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000a0', 'R',
  '00000000-0000-0000-0000-0000000000d3', '[]');
INSERT INTO manufacturing_orders(id, org_id, code, bom_id, source_id, target_id, quantity)
VALUES ('00000000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-0000000000a0', 'WO',
  '00000000-0000-0000-0000-0000000000d3', '00000000-0000-0000-0000-0000000000d1',
  '00000000-0000-0000-0000-0000000000d2', 10000);
INSERT INTO mes_processes(id, org_id, code, name, setup_minutes, cycle_seconds, instruction, active)
VALUES ('00000000-0000-0000-0000-0000000000d6', '00000000-0000-0000-0000-0000000000a0', 'OP', '가공', 0, 1, '', true);
INSERT INTO mes_orders(order_id, item_id, lot_code, released_by, released_at)
VALUES ('00000000-0000-0000-0000-0000000000d5', '00000000-0000-0000-0000-0000000000d0', 'LOT',
  '00000000-0000-0000-0000-0000000000a1', '2026-12-16 09:00+09');
INSERT INTO manufacturing_job_cards(id, order_id, routing_id, work_center_id, ordinal, name, started_at, completed_at)
SELECT ('00000000-0000-0000-0000-0000000000e' || n)::uuid, '00000000-0000-0000-0000-0000000000d5',
  '00000000-0000-0000-0000-0000000000d4', '00000000-0000-0000-0000-0000000000c0', n, name, starts::timestamptz,
  ends::timestamptz
FROM (VALUES
  (1, '목요일 가동', '2026-12-17 08:00+09', '2026-12-17 16:00+09'),
  (2, '대기 중 다른 작업', '2026-12-17 14:30+09', '2026-12-17 15:00+09'),
  (3, '겹친 기록', '2026-12-17 08:30+09', '2026-12-17 09:30+09'),
  (4, '일요일 가동', '2026-12-20 10:00+09', '2026-12-20 11:00+09'),
  (5, '월요일 가동', '2026-12-21 14:00+09', NULL),
  (6, '전날부터 가동', '2026-12-16 23:00+09', '2026-12-17 01:00+09'),
  (7, '고장난 작업', '2026-12-21 09:00+09', NULL),
  (8, '기간 전 작업', '2026-12-15 09:00+09', '2026-12-15 10:00+09')
) AS c(n, name, starts, ends);
INSERT INTO mes_operations(job_card_id, order_id, process_id, setup_minutes, cycle_seconds, instruction, material_ids, state, equipment_id)
SELECT id, order_id, '00000000-0000-0000-0000-0000000000d6', 0, CASE WHEN ordinal = 5 THEN 60 ELSE 36 END, '', '{}',
  CASE ordinal WHEN 5 THEN 'RUNNING' WHEN 7 THEN 'STOPPED' ELSE 'DONE' END,
  CASE WHEN ordinal = 7 THEN '00000000-0000-0000-0000-0000000000c2' ELSE '00000000-0000-0000-0000-0000000000c1' END::uuid
FROM manufacturing_job_cards;
INSERT INTO mes_events(id, operation_id, kind, at, actor_id, equipment_id, good, scrap, reason_id)
SELECT coalesce(e.id::uuid, gen_random_uuid()), p.job_card_id, e.kind, e.at::timestamptz,
  '00000000-0000-0000-0000-0000000000a1', p.equipment_id, e.good, e.scrap,
  ('00000000-0000-0000-0000-0000000000b' || e.reason)::uuid
FROM (VALUES
  (NULL, 1, 'START', '2026-12-17 08:00+09', 0, 0, NULL),
  (NULL, 1, 'STOP', '2026-12-17 10:00+09', 0, 0, 1),
  (NULL, 1, 'RESUME', '2026-12-17 11:00+09', 0, 0, NULL),
  (NULL, 1, 'REPORT', '2026-12-17 13:59+09', 500, 10, 4),
  ('00000000-0000-0000-0000-0000000000f1', 1, 'REPORT', '2026-12-17 13:59+09', 999, 9, 4),
  (NULL, 1, 'STOP', '2026-12-17 14:00+09', 0, 0, 2),
  (NULL, 1, 'RESUME', '2026-12-17 15:00+09', 0, 0, NULL),
  (NULL, 1, 'COMPLETE', '2026-12-17 16:00+09', 0, 0, NULL),
  (NULL, 2, 'START', '2026-12-17 14:30+09', 0, 0, NULL),
  (NULL, 2, 'COMPLETE', '2026-12-17 15:00+09', 0, 0, NULL),
  (NULL, 3, 'START', '2026-12-17 08:30+09', 0, 0, NULL),
  (NULL, 3, 'COMPLETE', '2026-12-17 09:30+09', 0, 0, NULL),
  (NULL, 4, 'START', '2026-12-20 10:00+09', 0, 0, NULL),
  (NULL, 4, 'COMPLETE', '2026-12-20 11:00+09', 0, 0, NULL),
  (NULL, 5, 'START', '2026-12-21 14:00+09', 0, 0, NULL),
  (NULL, 5, 'REPORT', '2026-12-21 14:30+09', 50, 0, NULL),
  (NULL, 6, 'START', '2026-12-16 23:00+09', 0, 0, NULL),
  (NULL, 6, 'REPORT', '2026-12-16 23:30+09', 20, 0, NULL),
  (NULL, 6, 'COMPLETE', '2026-12-17 01:00+09', 0, 0, NULL),
  (NULL, 7, 'START', '2026-12-21 09:00+09', 0, 0, NULL),
  (NULL, 7, 'STOP', '2026-12-21 10:00+09', 0, 0, 3),
  (NULL, 8, 'START', '2026-12-15 09:00+09', 0, 0, NULL),
  (NULL, 8, 'COMPLETE', '2026-12-15 10:00+09', 0, 0, NULL)
) AS e(id, n, kind, at, good, scrap, reason)
JOIN manufacturing_job_cards c ON c.ordinal = e.n
JOIN mes_operations p ON p.job_card_id = c.id;
INSERT INTO mes_events(operation_id, kind, at, actor_id, voids_id, note)
SELECT operation_id, 'VOID', '2026-12-17 14:00+09', actor_id, id, '잘못 보고'
FROM mes_events WHERE id = '00000000-0000-0000-0000-0000000000f1';

-- 격리한 test-db에서 사번 AXPERF- 접두사의 가상 사원 1만 명을 만든다.
\set ON_ERROR_STOP on
DO $$
BEGIN
  IF current_database() <> 'ax_e2e' THEN
    RAISE EXCEPTION 'ax_e2e 테스트 DB가 필요합니다';
  END IF;
END $$;

INSERT INTO employees(employee_no, name, org_id, hire_date)
SELECT 'AXPERF-' || lpad(i::text, 5, '0'), '성능시험' || i,
       CASE WHEN i % 2 = 1 THEN '11111111-1111-4111-8111-111111111111'::uuid
            ELSE '22222222-2222-4222-8222-222222222222'::uuid END, DATE '2026-01-01'
FROM generate_series(1,10000) AS g(i)
ON CONFLICT DO NOTHING;
ANALYZE employees;

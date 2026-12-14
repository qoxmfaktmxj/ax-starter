-- service.ts:276-288 투입시간 등록. 날짜와 금액은 TS처럼 문자열로 넘긴다.
INSERT INTO project_time_entries (task_id, employee_id, date, minutes, hourly_rate, cost, created_by)
VALUES ($1, $2, $3::text::date, $4, $5::text::numeric, $6::text::numeric, $7)
RETURNING id

-- org-master/reorganization.ts:727-740. 업무 시간대 오늘까지 효력일이 된 예약(시간대는 바인드 파라미터).
SELECT id FROM hr_reorganizations
WHERE status = 'CONFIRMED' AND effective_on <= (clock_timestamp() AT TIME ZONE $1)::date
ORDER BY effective_on ASC, confirmed_at ASC
LIMIT 20

-- org-master/reorganization.ts:496-503. 변경 항목을 요청 순서대로(seq 0부터) 넣는다.
INSERT INTO hr_reorganization_changes (plan_id, seq, change)
SELECT $1, (t.ord - 1)::int, t.value
FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS t(value, ord)

-- org-master/reorganization.ts:108-119. 개편안들의 변경 항목(순번 순).
SELECT plan_id, change, before_unit FROM hr_reorganization_changes WHERE plan_id = ANY($1) ORDER BY seq ASC

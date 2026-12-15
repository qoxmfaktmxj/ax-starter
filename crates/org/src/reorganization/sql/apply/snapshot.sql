-- org-master/reorganization.ts:683-699. 부서 변경 전 값(과거 조직도를 되돌릴 때 쓴다).
UPDATE hr_reorganization_changes
SET before_unit = $3
WHERE plan_id = $1 AND change ->> 'orgId' = $2 AND change ->> 'kind' <> 'ASSIGN'

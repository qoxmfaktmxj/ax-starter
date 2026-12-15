-- org-master/service.ts:110-116. 확정(예약)한 조직개편안의 변경 항목.
SELECT c.change
FROM hr_reorganization_changes c
JOIN hr_reorganizations r ON r.id = c.plan_id
WHERE r.status = 'CONFIRMED'

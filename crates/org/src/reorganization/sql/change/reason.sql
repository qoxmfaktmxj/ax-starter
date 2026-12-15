-- org-master/reorganization.ts:468-473. 발령 사유가 있는지.
SELECT id FROM hr_basis WHERE id = $1 AND kind = 'REASON'

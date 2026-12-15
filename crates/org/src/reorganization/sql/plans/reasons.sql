-- org-master/reorganization.ts:407-411. 발령 사유.
SELECT id, name FROM hr_basis WHERE kind = 'REASON' ORDER BY code ASC

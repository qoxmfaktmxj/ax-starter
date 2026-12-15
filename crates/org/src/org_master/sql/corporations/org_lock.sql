-- org-master/corporations.ts:142-146. 배정을 바꿀 부서.
SELECT id FROM organizations WHERE id = $1 FOR UPDATE

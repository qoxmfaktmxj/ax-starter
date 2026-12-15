-- org-master/service.ts:95-101. 변경할 부서.
SELECT row_version FROM organizations WHERE id = $1 FOR NO KEY UPDATE

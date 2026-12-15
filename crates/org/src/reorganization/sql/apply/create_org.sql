-- org-master/reorganization.ts:636-641. 신설 부서.
INSERT INTO organizations (id, code, name, parent_id) VALUES ($1, $2, $3, $4)

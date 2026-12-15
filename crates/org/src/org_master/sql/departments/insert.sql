-- org-master/service.ts:157-165. 코드가 겹치면 행이 없다(호출 측이 409로 바꾼다).
INSERT INTO organizations (code, name, parent_id)
VALUES ($1, $2, $3)
ON CONFLICT (code) DO NOTHING
RETURNING id, row_version

-- org-master/service.ts:130-132. 폐지 여부를 포함한 전체 부서 계층.
SELECT id, code, parent_id, closed_on IS NOT NULL AS "closed!" FROM organizations

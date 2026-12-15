-- org-master/reorganization.ts:562-566. 적용할 개편안의 현재 상태.
SELECT status::text AS "status!" FROM hr_reorganizations WHERE id = $1 FOR UPDATE

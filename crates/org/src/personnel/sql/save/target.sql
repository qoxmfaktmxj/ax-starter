-- personnel/service.ts:226-241, :337-345. 처리할 수 있는 분류의 기록.
SELECT "employee_id", "kind"::text AS "kind!"
FROM "personnel_records"
WHERE "id" = $1 AND "kind"::text = ANY($2)

-- organization/service.ts:262-273. 요청 계정과 대상 계정을 id 순서로 잠근다(교차 변경도 같은 순서).
SELECT id, issuer, org_id, active, role_code, data_scope, authz_version, row_version
FROM app_users
WHERE id = ANY($1)
ORDER BY id ASC
FOR UPDATE

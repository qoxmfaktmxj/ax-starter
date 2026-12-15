-- organization/service.ts:181-188. 조직장 변경 대상 조직.
SELECT row_version FROM organizations WHERE id = $1 FOR NO KEY UPDATE

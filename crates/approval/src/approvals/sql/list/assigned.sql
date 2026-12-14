-- approvals/service.ts:259-275 listApprovals("pending" | "processed"). $1 계정, $2 사원, $3 사원 조직,
-- $4가 참이면 대기 단계, 거짓이면 이 계정이 처리한 단계가 있는 신청이다.
SELECT r.id, r.receipt, r.status::text AS "status!", r.row_version, r.kind, r.title, r.applicant,
       r.organization, floor(extract(epoch FROM r.submitted_at) * 1000)::int8 AS "submitted_ms!",
       s.label AS "current_step?"
FROM approval_requests r
LEFT JOIN approval_steps s ON s.request_id = r.id AND s.status = 'PENDING'
WHERE EXISTS (
    SELECT 1 FROM approval_steps a
    WHERE a.request_id = r.id AND a.account_id = $1 AND a.employee_id = $2
      AND (a.required_org_id IS NULL OR a.required_org_id = $3)
      AND (($4::bool AND a.status = 'PENDING') OR (NOT $4::bool AND a.acted_by = $1))
)
ORDER BY r.submitted_at DESC, r.id DESC
OFFSET $5
LIMIT $6

-- approvals/service.ts:252-258, 265-275 listApprovals("mine"). 소유자 조회 권한이 있는 유형의 내 신청.
-- 제출 시각은 JS Date와 같게 밀리초로 내림해 epoch 밀리초로 낸다(JS 범위 판정과 ISO 문자열은 Rust가 한다).
SELECT r.id, r.receipt, r.status::text AS "status!", r.row_version, r.kind, r.title, r.applicant,
       r.organization, floor(extract(epoch FROM r.submitted_at) * 1000)::int8 AS "submitted_ms!",
       s.label AS "current_step?"
FROM approval_requests r
LEFT JOIN approval_steps s ON s.request_id = r.id AND s.status = 'PENDING'
WHERE r.owner_id = $1 AND r.kind = ANY($2::text[])
ORDER BY r.submitted_at DESC, r.id DESC
OFFSET $3
LIMIT $4

-- education-requests/service.ts:62-82 draftSummaries(...).limit(1). 상신하지 않은 내 초안 중 최근 수정한 것.
-- 수정 시각은 JS Date와 같게 밀리초로 내림해 epoch 밀리초로 낸다.
SELECT d.id, d.row_version, floor(extract(epoch FROM d.updated_at) * 1000)::int8 AS "updated_ms!",
       c.id AS "course_id?", c.code AS "course_code?", c.name AS "course_name?"
FROM education_drafts d
LEFT JOIN education_courses c ON d.course_id = c.id
WHERE d.owner_id = $1
  AND NOT EXISTS (SELECT 1 FROM education_submissions s WHERE s.draft_id = d.id)
ORDER BY d.updated_at DESC, d.id DESC
LIMIT 1

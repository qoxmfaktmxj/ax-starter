SELECT e.id,e.code,e.name,e.accepting_requests,
       CASE WHEN training_offerings.id IS NOT NULL THEN
         coalesce(c.active AND training_offerings.open
           AND $1::date BETWEEN training_offerings.enroll_from AND training_offerings.enroll_through
           AND (SELECT count(*)::int FROM education_submissions s
                JOIN approval_requests a ON a.id=s.approval_id
                WHERE s.course_id=training_offerings.education_course_id
                  AND a.status IN ('PENDING','APPROVED'))
             < training_offerings.capacity, false)
       END AS "available?"
FROM education_courses e
LEFT JOIN training_offerings ON training_offerings.education_course_id=e.id
LEFT JOIN training_courses c ON c.id=training_offerings.course_id
ORDER BY e.code

-- org-master/reorganization.ts:662-671. 개편안 발령 이력.
INSERT INTO hr_appointments (employee_id, effective_date, reason_id, reason, before_assignment, after_assignment,
    actor_id, applied_at)
VALUES ($1, $2::text::date, $3, $4, $5, $6, $7, clock_timestamp())

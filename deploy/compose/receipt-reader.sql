-- 격리된 local/test DB에서 입고 조회에 필요한 열만 허용한다.
\set ON_ERROR_STOP on
BEGIN;
SELECT 'CREATE ROLE ax_receipt_reader LOGIN PASSWORD ''local-receipts-fixture'''
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ax_receipt_reader') \gexec
GRANT USAGE ON SCHEMA public TO ax_receipt_reader;
GRANT SELECT (id, active, authz_version, role_code, data_scope, org_id) ON app_users TO ax_receipt_reader;
GRANT SELECT (id, received_at, order_id, source_line_id, quantity, location) ON purchase_receipts TO ax_receipt_reader;
GRANT SELECT (id, number, approval_id) ON purchase_orders TO ax_receipt_reader;
GRANT SELECT (id, organization, org_id) ON approval_requests TO ax_receipt_reader;
GRANT SELECT (approval_id, source_line_id, code, name, unit) ON purchase_lines TO ax_receipt_reader;
COMMIT;

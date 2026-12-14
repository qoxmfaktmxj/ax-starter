-- 요청 컨텍스트 시험 데이터. crates/auth/tests/context.rs와 tests/integration/request-context.test.ts가
-- 같은 파일을 읽고 {{OIDC_ISSUER}}를 각자 설정한 issuer로 바꿔 실행한다. 가상 값만 쓴다.
-- 두 provider 사용자는 나중에 만든 account를 먼저 넣어, 정렬 없는 LIMIT 1이면 다른 계정을 고르게 한다.
DELETE FROM app_users WHERE subject LIKE 'ctx-%';
DELETE FROM "user" WHERE id LIKE 'ctx-%';

INSERT INTO "user" (id, name, email, username) VALUES
  ('ctx-user-a', 'ctx-a', 'ctx-a@example.invalid', 'ctx-both-a'),
  ('ctx-user-b', 'ctx-b', 'ctx-b@example.invalid', 'ctx-both-b'),
  ('ctx-user-c', 'ctx-c', 'ctx-c@example.invalid', 'ctx-both-c'),
  ('ctx-user-inactive', 'ctx-inactive', 'ctx-inactive@example.invalid', 'ctx-inactive'),
  ('ctx-user-scope', 'ctx-scope', 'ctx-scope@example.invalid', 'ctx-scope'),
  ('ctx-user-no-app-user', 'ctx-no-app-user', 'ctx-no-app-user@example.invalid', 'ctx-no-app-user'),
  ('ctx-user-no-account', 'ctx-no-account', 'ctx-no-account@example.invalid', 'ctx-no-account'),
  ('ctx-user-no-username', 'ctx-no-username', 'ctx-no-username@example.invalid', NULL);

INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES
  -- a: credential이 먼저 생겼다.
  ('ctx-account-a-oidc', 'ctx-sub-a', 'local-oidc', 'ctx-user-a', '2026-01-02 00:00:00', '2026-01-02 00:00:00'),
  ('ctx-account-a-credential', 'ctx-user-a', 'credential', 'ctx-user-a', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  -- b: local-oidc가 먼저 생겼다.
  ('ctx-account-b-credential', 'ctx-user-b', 'credential', 'ctx-user-b', '2026-01-02 00:00:00', '2026-01-02 00:00:00'),
  ('ctx-account-b-oidc', 'ctx-sub-b', 'local-oidc', 'ctx-user-b', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  -- c: 생성 시각이 같으면 account id가 작은 쪽(ctx-tie-a, local-oidc).
  ('ctx-tie-b', 'ctx-user-c', 'credential', 'ctx-user-c', '2026-01-03 00:00:00', '2026-01-03 00:00:00'),
  ('ctx-tie-a', 'ctx-sub-c', 'local-oidc', 'ctx-user-c', '2026-01-03 00:00:00', '2026-01-03 00:00:00'),
  ('ctx-account-inactive', 'ctx-user-inactive', 'credential', 'ctx-user-inactive', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  ('ctx-account-scope', 'ctx-user-scope', 'credential', 'ctx-user-scope', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  ('ctx-account-no-app-user', 'ctx-user-no-app-user', 'credential', 'ctx-user-no-app-user', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  ('ctx-account-no-account', 'ctx-gh-1', 'github', 'ctx-user-no-account', '2026-01-01 00:00:00', '2026-01-01 00:00:00'),
  ('ctx-account-no-username', 'ctx-user-no-username', 'credential', 'ctx-user-no-username', '2026-01-01 00:00:00', '2026-01-01 00:00:00');

INSERT INTO app_users (id, issuer, subject, active, role_code, data_scope, authz_version) VALUES
  ('c0000000-0000-4000-8000-000000000001', 'local-password', 'ctx-both-a', 1, 'PURCHASER', 'SELF', 4),
  ('c0000000-0000-4000-8000-000000000002', '{{OIDC_ISSUER}}', 'ctx-sub-a', 1, 'HR_ADMIN', 'ALL', 1),
  ('c0000000-0000-4000-8000-000000000003', 'local-password', 'ctx-both-b', 1, 'PURCHASER', 'SELF', 1),
  ('c0000000-0000-4000-8000-000000000004', '{{OIDC_ISSUER}}', 'ctx-sub-b', 1, 'ORG_MANAGER', 'ORG', 1),
  ('c0000000-0000-4000-8000-000000000005', 'local-password', 'ctx-both-c', 1, 'PURCHASER', 'SELF', 1),
  ('c0000000-0000-4000-8000-000000000006', '{{OIDC_ISSUER}}', 'ctx-sub-c', 1, 'EDUCATION_REVIEWER', 'SELF', 1),
  ('c0000000-0000-4000-8000-000000000007', 'local-password', 'ctx-inactive', 0, 'ORG_MANAGER', 'ORG', 1),
  ('c0000000-0000-4000-8000-000000000008', 'local-password', 'ctx-scope', 1, 'ORG_MANAGER', 'ORG_TREE', 1),
  ('c0000000-0000-4000-8000-000000000009', 'local-password', 'ctx-no-account', 1, 'ORG_MANAGER', 'ORG', 1);

-- 데스크톱 세션이라 두 구현 모두 서명 없는 Bearer 토큰으로 찾는다. 6일 12시간 뒤 만료라 갱신 대상이 아니다.
INSERT INTO session (id, token, user_id, expires_at, updated_at, desktop_authorized)
SELECT 'ctx-session-' || suffix, 'ctx-token-' || suffix, 'ctx-user-' || suffix,
       (now() AT TIME ZONE 'UTC') + interval '6 days 12 hours', now() AT TIME ZONE 'UTC', true
FROM unnest(ARRAY['a', 'b', 'c', 'inactive', 'scope', 'no-app-user', 'no-account', 'no-username']) AS suffix;

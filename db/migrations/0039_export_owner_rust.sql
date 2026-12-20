-- Node Worker가 없는 설치에서 빈 DB도 Rust Worker가 출력을 처리하게 한다(Task 10.3).
-- 기존 설치는 export-reconcile --takeover로 이미 rust라 바뀌지 않는다.
UPDATE "export_switch" SET "owner" = 'rust';

# ADR 0003. Rust 단일 백엔드

2026-12-20 채택. ADR 0001의 "하나의 Rust 서버와 별도 Rust Worker" 목표를 실행 구조로 확정한다. 계획은 [Rust 백엔드 통합 계획](../superpowers/plans/2026-12-14-rust-backend-unification.md), 단계별 결과는 [진행 기록](../PROGRESS.md)에 있다.

업무 API, 인증, 메일, 채팅, 파일, 출력은 Rust `ax-server`가 처리하고, 출력물 생성과 주기 작업은 Rust `ax-worker`가 처리한다. Caddy는 포털 정적 파일을 제공하고 `/api/*` 전체를 `ax-server`로 보낸다. Next Route Handler, TypeScript 업무 Service, Node Worker(pg-boss)는 Task 10.4에서 지웠다. Node는 포털 빌드와 시험 도구에만 쓴다.

전환 중 기존 설치를 깨지 않도록 다음 형식은 그대로 유지한다.

- 인증: Better Auth 1.7.7의 서명 쿠키 이름과 형식, 비밀번호 해시(scrypt, `salt:key`), 세션, OIDC state, 기기 코드 표. 기존 세션과 계정은 다시 로그인하거나 비밀번호를 바꾸지 않고 이어 쓴다.
- 마이그레이션: Drizzle 저널(`db/migrations/meta/_journal.json`, `drizzle.__drizzle_migrations`)과 SQL 원문 해시. 이미 적용한 마이그레이션은 다시 실행하지 않는다.
- 출력: `export_switch.owner`와 `scripts/export-reconcile.mjs --takeover`로 남은 Node 작업을 Rust로 넘긴다. 빈 DB는 마이그레이션 0039에서 바로 rust다.
- API: 경로와 메서드는 `tests/api/route-baseline.json` 129개를 기준으로 하고 `pnpm api:check`가 누락을 검사한다. 응답 형식은 Zod 벡터와 HTTP 시험(`tests/api`)으로 확인한다.

결과: 서버 언어와 배포 이미지가 하나가 되고, 권한과 멱등성, 감사 규칙을 `ax-kernel` 한 곳에서 판정한다. Next로 되돌리는 경로는 남기지 않는다. 되돌려야 하면 Task 10.4 이전 커밋을 배포하고, 그 사이에 추가된 마이그레이션의 호환을 먼저 확인한다. 외부 공개 사이트가 필요하면 별도 프론트엔드로 두고 같은 API를 쓴다.

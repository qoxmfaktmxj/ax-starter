---
name: new-module
description: Add a new business module to this ax-starter repository after the employee Reference is working. Use when implementing another domain workflow with the same auth, grid, file, export, and audit boundaries.
---

# 새 업무 모듈 추가

먼저 `docs/PROGRESS.md`와 `PRODUCT.md`에서 실제 완료된 Reference 범위를 확인한다. 비교 기준은 `packages/contracts/employees.ts`, `crates/auth/src/policy.rs`, `crates/org/src/employees`, `packages/grid/DataGrid.tsx`, `apps/web/app/employees/page.tsx`다. 작은 업무의 전체 모양은 `crates/org/src/hr_register`와 `apps/web/app/hr-register/page.tsx`가 읽기 쉽다. 테스트 위치는 `tests/api`(HTTP), `tests/e2e`(브라우저), 각 crate의 단위 시험과 `crates/*/tests`다.

화면 구현 전 루트 [DESIGN.md](../../../DESIGN.md)에서 메뉴 A/B, 그리드 개수 또는 비그리드 유형을 정한다. 공통 셸, 입력, 버튼, 내보내기와 실제 템플릿의 경로는 해당 문서를 따른다. 화면 코드와 CSS는 [코딩 컨벤션](../../../docs/CONVENTIONS.md)을 따른다.

새 업무의 행 식별자, 입력값, 상태, 권한, 감사 대상, 출력 필요 여부를 먼저 확정한다. 사원 필드나 HR 역할을 그대로 복제하지 않는다.

## 코드 위치

| 성격 | 위치 |
| --- | --- |
| 화면이 쓰는 계약(Zod 스키마와 타입) | `packages/contracts/<업무>.ts` |
| 본문 검증, 권한 판정과 트랜잭션, HTTP 경계 | `crates/<업무>/src/<모듈>/`의 `dto.rs`, `service.rs`, `routes.rs`. 긴 SQL은 같은 모듈의 `sql/` |
| DB를 쓰지 않는 계산 규칙 | `crates/rules/src` |
| 오류, 멱등 명령, 재인가 쓰기, 감사, 잠금, 본문 검증 도구 | `crates/kernel/src`의 `error`, `command`, `write`, `audit`, `lock`, `validate` |
| 역할과 필드 권한 | `crates/auth/src/policy.rs`. 화면용 `packages/core/authz.ts`와 같아야 하며 `pnpm exec tsx scripts/policy-vectors.mjs`로 비교 벡터를 다시 만든다. |
| 화면 | `apps/web/app/<경로>/page.tsx`. [PageShell](../../../apps/web/app/PageShell.tsx)로 조립한다. |
| 출력물과 주기 작업 | `crates/worker/src`의 `exports.rs`, `periodic.rs` |

백엔드는 Rust 하나다. `packages`와 `apps`에 서버 구현을 만들지 않는다.

## 등록할 곳

1. 스키마가 바뀌면 `ax-server migrate new <이름>`으로 `db/migrations`에 파일을 만든다. 적용한 뒤 `cargo sqlx prepare --workspace -- --all-targets`로 `.sqlx`를 갱신한다.
2. 라우터는 crate의 `router()`에 넣는다. crate가 새로 생기면 루트 `Cargo.toml`, `crates/server/Cargo.toml`, `crates/server/src/main.rs`의 `modules()`, `crates/server/Dockerfile`에도 넣는다.
3. `pnpm api:generate`로 OpenAPI와 클라이언트 타입을 만들고, 경로와 메서드를 `tests/api/route-baseline.json`에 넣는다. `pnpm api:check`가 둘을 검사한다.
4. 화면 경로는 `apps/web-portal/main.tsx`의 라우트 표, `deploy/caddy/Caddyfile`의 `@portal path`, `apps/web/app/navigation.ts`의 메뉴에 넣는다. `node scripts/portal-routes.mjs`가 앞의 두 곳을 검사한다.

## 지킬 경계

조회와 저장은 서버 Service에서 기능, 행 범위, 필드 read/write/export를 검사한다. 수정 가능한 행은 rowVersion과 원자적 일괄 저장, 요청 ID 멱등성을 검토한다. 실패 저장은 입력을 유지하고 감사의 commit 의미를 구분한다. 파일과 출력이 필요하면 `crates/groupware/src/storage.rs`와 `crates/worker/src/render`를 활용하되 새 backend나 서식을 근거 없이 추가하지 않는다. Grid 화면은 `DataGrid`의 업무 중립 props만 사용하고 AG Grid 타입을 화면 밖에 노출하지 않는다.

## 검증

새 모듈의 성공 기준을 해당 API, PostgreSQL을 쓰는 시험, 브라우저 흐름으로 작성한다. `pnpm check`, `pnpm test`, 격리 DB를 지정한 `cargo test --workspace`, `./scripts/test-clients.ps1 -Stage Web`(격리 test 프로필의 `pnpm test:api`와 `pnpm e2e`), `pnpm build`를 실제로 실행한다. 미실행 검사와 운영 연결 조건은 `docs/PROGRESS.md`에 남긴다.
